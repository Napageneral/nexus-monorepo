import Foundation
import NexusKit
import Testing
@testable import Nexus

@Suite struct IOSRuntimeChatTransportTests {
    @Test func resolvesOnlyTheSelectedLane() throws {
        let snapshot = try JSONDecoder().decode(IOSRuntimeChatTransport.Snapshot.self, from: Data("""
        {"default_lane_id":"one","lanes":[
          {"lane_id":"one","lane_mode":"agent","agent_id":"a","session_id":"s1"},
          {"lane_id":"two","lane_mode":"agent","agent_id":"b","session_id":null},
          {"lane_id":"child","lane_mode":"worker_session","agent_id":"b","session_id":"s2"}
        ]}
        """.utf8))
        #expect(snapshot.resolve("main")?.lane_id == "one")
        #expect(snapshot.resolve("agent:b:main")?.lane_id == "two")
        #expect(snapshot.resolve("s2")?.lane_id == "child")
        #expect(snapshot.resolve("agent:b:old") == nil)
        #expect(snapshot.resolve("missing") == nil)
    }

    @Test func laneCompletionUsesRequestAndSessionIDs() throws {
        let event = try JSONDecoder().decode(IOSRuntimeChatTransport.LaneEvent.self, from: Data("""
        {"event_name":"lane.state-changed","data":{"request_id":"chat:1","session_id":"s","run_state":"idle"}}
        """.utf8))
        #expect(event.completion?.runId == "chat:1")
        #expect(event.completion?.sessionId == "s")
        #expect(event.completion?.state == "final")
    }

    @Test func requestsFailFastWhenRuntimeNotConnected() async {
        let runtime = RuntimeNodeSession()
        let transport = IOSRuntimeChatTransport(runtime: runtime)

        do {
            _ = try await transport.requestHistory(sessionKey: "node-test")
            Issue.record("Expected requestHistory to throw when runtime not connected")
        } catch {}

        do {
            _ = try await transport.sendMessage(
                sessionKey: "node-test",
                message: "hello",
                thinking: "low",
                idempotencyKey: "idempotency",
                attachments: [])
            Issue.record("Expected sendMessage to throw when runtime not connected")
        } catch {}

        do {
            _ = try await transport.requestHealth(timeoutMs: 250)
            Issue.record("Expected requestHealth to throw when runtime not connected")
        } catch {}
    }
}
