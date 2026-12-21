import NexusChatUI
import NexusKit
import NexusProtocol
import Foundation

struct IOSRuntimeChatTransport: NexusChatTransport, Sendable {
    private let runtime: RuntimeNodeSession

    init(runtime: RuntimeNodeSession) {
        self.runtime = runtime
    }

    struct Snapshot: Decodable {
        struct Lane: Decodable {
            let lane_id: String
            let lane_mode: String
            let agent_id: String?
            let session_id: String?
            let active_request_id: String?
        }

        let default_lane_id: String?
        let lanes: [Lane]

        func resolve(_ key: String) -> Lane? {
            let exact = self.lanes.filter { $0.session_id == key }
            if !exact.isEmpty { return exact.count == 1 ? exact.first : nil }
            if key == "main" || key == "global" {
                return self.lanes.first { $0.lane_id == self.default_lane_id }
            }
            let matching = self.lanes.filter { lane in
                guard lane.lane_mode == "agent", let agent = lane.agent_id else { return false }
                return key == SessionKey.makeAgentSessionKey(agentId: agent, baseKey: "main")
            }
            return matching.count == 1 ? matching.first : nil
        }
    }

    private struct SnapshotParams: Encodable { let include_child_lanes: Bool }
    private struct AbortParams: Encodable { let lane_id: String }
    private struct ListParams: Encodable { let limit: Int? }
    private struct HistoryParams: Encodable { let session_id: String }
    private struct SendParams: Encodable {
        let lane_id: String
        let message: String
        let thinking: String
        let idempotency_key: String
        let attachments: [NexusChatAttachmentPayload]?
    }

    private func encode(_ params: some Encodable) throws -> String {
        String(decoding: try JSONEncoder().encode(params), as: UTF8.self)
    }

    private func resolveLane(_ key: String) async throws -> Snapshot.Lane? {
        let params = SnapshotParams(include_child_lanes: true)
        let res = try await self.runtime.request(method: "chat.snapshot", paramsJSON: self.encode(params), timeoutSeconds: 15)
        return try JSONDecoder().decode(Snapshot.self, from: res).resolve(key)
    }

    func abortRun(sessionKey: String, runId: String) async throws {
        // Abort is lane-wide. Check ownership against the latest snapshot.
        guard let lane = try await self.resolveLane(sessionKey), lane.active_request_id == runId else { return }
        let params = AbortParams(lane_id: lane.lane_id)
        _ = try await self.runtime.request(method: "chat.abort", paramsJSON: self.encode(params), timeoutSeconds: 10)
    }

    func listSessions(limit: Int?) async throws -> NexusChatSessionsListResponse {
        let params = ListParams(limit: limit.flatMap { $0 > 0 ? $0 : nil })
        let res = try await self.runtime.request(
            method: "agents.sessions.list", paramsJSON: self.encode(params), timeoutSeconds: 15)
        return try JSONDecoder().decode(NexusChatSessionsListResponse.self, from: res)
    }

    func history(sessionId: String) async throws -> Data {
        let params = HistoryParams(session_id: sessionId)
        return try await self.runtime.request(
            method: "agents.sessions.history", paramsJSON: self.encode(params), timeoutSeconds: 15)
    }

    func requestHistory(sessionKey: String) async throws -> NexusChatHistoryPayload {
        struct History: Decodable {
            let session_id: String
            let messages: [NexusKit.AnyCodable]
        }
        let lane = try await self.resolveLane(sessionKey)
        // A new lane has no session yet. Older sessions remain readable without a lane.
        if let lane, lane.session_id == nil {
            return NexusChatHistoryPayload(sessionKey: sessionKey, sessionId: nil, messages: [], thinkingLevel: nil)
        }
        let data = try await self.history(sessionId: lane?.session_id ?? sessionKey)
        let response = try JSONDecoder().decode(History.self, from: data)
        return NexusChatHistoryPayload(
            sessionKey: sessionKey, sessionId: response.session_id, messages: response.messages, thinkingLevel: nil)
    }

    func sendMessage(
        sessionKey: String,
        message: String,
        thinking: String,
        idempotencyKey: String,
        attachments: [NexusChatAttachmentPayload]) async throws -> NexusChatSendResponse
    {
        struct Queued: Decodable {
            let request_id: String
            let status: String
            let session_id: String
        }
        guard let lane = try await self.resolveLane(sessionKey) else {
            throw NSError(domain: "NexusChat", code: 1, userInfo: [NSLocalizedDescriptionKey: "No chat lane for this session"])
        }
        let params = SendParams(
            lane_id: lane.lane_id,
            message: message,
            thinking: thinking,
            idempotency_key: idempotencyKey,
            attachments: attachments.isEmpty ? nil : attachments)
        let res = try await self.runtime.request(method: "chat.send", paramsJSON: self.encode(params), timeoutSeconds: 35)
        let queued = try JSONDecoder().decode(Queued.self, from: res)
        return NexusChatSendResponse(runId: queued.request_id, status: queued.status, sessionId: queued.session_id)
    }

    func requestHealth(timeoutMs: Int) async throws -> Bool {
        let seconds = max(1, Int(ceil(Double(timeoutMs) / 1000.0)))
        let res = try await self.runtime.request(method: "runtime.health", paramsJSON: "{}", timeoutSeconds: seconds)
        return try JSONDecoder().decode(NexusRuntimeHealthOK.self, from: res).ok ?? false
    }

    struct LaneEvent: Decodable {
        struct Change: Decodable {
            let request_id: String?
            let session_id: String?
            let run_state: String?
            let aborted: Bool?
            let subtitle: String?
        }

        let event_name: String
        let data: Change

        var completion: NexusChatEventPayload? {
            guard self.event_name == "lane.state-changed" else { return nil }
            let state: String
            switch self.data.run_state {
            case "idle": state = self.data.aborted == true ? "aborted" : "final"
            case "error": state = "error"
            default: return nil
            }
            return NexusChatEventPayload(
                runId: self.data.request_id, sessionKey: nil, state: state, message: nil,
                errorMessage: self.data.subtitle, sessionId: self.data.session_id)
        }
    }

    func events() -> AsyncStream<NexusChatTransportEvent> {
        AsyncStream { continuation in
            let task = Task {
                let stream = await self.runtime.subscribeServerEvents()
                for await evt in stream {
                    if Task.isCancelled { return }
                    switch evt.event {
                    case "tick":
                        continuation.yield(.tick)
                    case "seqGap":
                        continuation.yield(.seqGap)
                    case "health":
                        guard let payload = evt.payload else { break }
                        let ok = (try? RuntimePayloadDecoding.decode(
                            payload,
                            as: NexusRuntimeHealthOK.self))?.ok ?? true
                        continuation.yield(.health(ok: ok))
                    case "chat":
                        guard let payload = evt.payload else { break }
                        if let event = try? RuntimePayloadDecoding.decode(payload, as: LaneEvent.self),
                           let chatPayload = event.completion
                        {
                            continuation.yield(.chat(chatPayload))
                        }
                    case "agent":
                        guard let payload = evt.payload else { break }
                        if let agentPayload = try? RuntimePayloadDecoding.decode(
                            payload,
                            as: NexusAgentEventPayload.self)
                        {
                            continuation.yield(.agent(agentPayload))
                        }
                    default:
                        break
                    }
                }
            }

            continuation.onTermination = { @Sendable _ in
                task.cancel()
            }
        }
    }
}
