import { afterEach, describe, expect, it, vi } from "vitest";
vi.mock("@aws-sdk/client-ec2", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@aws-sdk/client-ec2")>();
  return {
    ...actual,
    waitUntilInstanceRunning: vi.fn().mockResolvedValue({ state: "SUCCESS" }),
    waitUntilInstanceStopped: vi.fn().mockResolvedValue({ state: "SUCCESS" }),
    waitUntilImageAvailable: vi.fn().mockResolvedValue({ state: "SUCCESS" }),
  };
});

import { AwsEc2Provider, HetznerProvider, renderCloudInitScript } from "./cloud-provider.js";

describe("HetznerProvider", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  const provider = new HetznerProvider({
    apiToken: "token", networkId: "7", firewallId: "9", sshKeyIds: ["11"], snapshotId: "13",
  });

  const createOptions = {
    tenantId: "tenant-durable",
    planId: "cax11",
    hostedBootstrap: {
      tenantId: "tenant-durable",
      serverId: "srv-durable",
      runtimeAuthToken: "rt-durable",
      provisionToken: "prov-durable",
      frontdoorUrl: "https://frontdoor.test",
      runtimeTokenIssuer: "https://frontdoor.test",
      runtimeTokenSecret: "secret",
    },
    imageId: "snapshot-recovery-77",
    serverName: "nex-tenant-durable-recover",
  };

  const limit = 1024 * 1024;
  const marker = "private-hetzner-response-7a93";
  const jsonOperations = [
    { operation: "create_image", run: () => provider.createRecoveryPoint("123", "snapshot") },
    { operation: "create_server", run: () => provider.createServer(createOptions) },
    { operation: "get_server", run: () => provider.getServerStatus("123") },
  ];

  function stubResponse(chunks: Uint8Array[], init?: ResponseInit) {
    const cancel = vi.fn();
    const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
      const chunk = chunks.shift();
      if (chunk) controller.enqueue(chunk);
      else controller.close();
    });
    // Keep unread chunks observable, including the first pull and cancellation at the limit.
    const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(body, init));
    vi.stubGlobal("fetch", fetchMock);
    return { fetchMock, pull, cancel };
  }

  describe.each([
    ...jsonOperations,
    { operation: "destroy_server", run: () => provider.destroyServer("123") },
  ])("$operation", ({ operation, run }) => {
    it.each([
      { status: 503, body: JSON.stringify({ error: { message: marker } }) },
      { status: 502, body: marker },
      { status: 307, body: marker },
    ])("discards HTTP $status without reading or retrying", async ({ status, body }) => {
      const { fetchMock, pull, cancel } = stubResponse([Buffer.from(body)], { status });
      await expect(run()).rejects.toMatchObject({ message: `hetzner_${operation}_failed_${status}` });
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(fetchMock.mock.calls[0]![1].redirect).toBe("manual");
    });
  });

  describe.each(jsonOperations)("$operation JSON", ({ operation, run }) => {
    it.each([undefined, "1"])("cancels one byte over the limit with Content-Length %s", async (length) => {
      const prefix = Buffer.from(JSON.stringify({ marker, text: "🌙" }));
      const { fetchMock, cancel, pull } = stubResponse([
        prefix, Buffer.alloc(limit - prefix.length, 32), Buffer.from(" "),
      ], { headers: length ? { "content-length": length } : {} });
      await expect(run()).rejects.toMatchObject({ message: `hetzner_${operation}_response_too_large` });
      expect(pull).toHaveBeenCalledTimes(3);
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("rejects an oversized declared length before reading", async () => {
      const { fetchMock, cancel, pull } = stubResponse([Buffer.from(marker)], {
        headers: { "content-length": String(limit + 1) },
      });
      await expect(run()).rejects.toMatchObject({ message: `hetzner_${operation}_response_too_large` });
      expect(pull).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalledOnce();
      expect(fetchMock).toHaveBeenCalledOnce();
    });

    it("never includes malformed JSON in errors", async () => {
      const { fetchMock } = stubResponse([Buffer.from(`{"message":"${marker}"`)]);
      await expect(run()).rejects.toMatchObject({ message: `hetzner_${operation}_invalid_response` });
      expect(fetchMock).toHaveBeenCalledOnce();
    });
  });

  it("decodes split UTF-8 at exactly 1 MiB", async () => {
    const json = Buffer.from(JSON.stringify({
      server: { status: "running", public_net: { ipv4: { ip: "test-🌙" } } },
    }));
    const split = json.indexOf("🌙") + 1;
    const { cancel } = stubResponse([
      json.subarray(0, split), json.subarray(split), Buffer.alloc(limit - json.length, 32),
    ], { headers: { "content-length": String(limit) } });
    await expect(provider.getServerStatus("123")).resolves.toMatchObject({ state: "running", publicIp: "test-🌙" });
    expect(cancel).not.toHaveBeenCalled();
  });

  it("accepts create and action responses at the limit without replaying mutations", async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response('{"server":{"id":123}}'.padEnd(limit)))
      .mockResolvedValueOnce(new Response('{"action":{"id":1}}'.padEnd(limit)))
      .mockResolvedValueOnce(Response.json({ action: { id: 2 } }));
    vi.stubGlobal("fetch", fetchMock);
    await expect(provider.createServer(createOptions)).resolves.toMatchObject({ providerServerId: "123" });
    expect(fetchMock).toHaveBeenCalledTimes(3);
  });

  it("keeps stream errors out of status failures", async () => {
    const body = new ReadableStream({ start(controller) { controller.error(new Error(marker)); } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(new Response(body)));
    await expect(provider.getServerStatus("123")).rejects.toMatchObject({
      message: "hetzner_get_server_invalid_response",
    });
  });

  it.each([200, 404])("discards unused delete responses on HTTP %i", async (status) => {
    const { fetchMock, pull, cancel } = stubResponse([Buffer.from(marker)], { status });
    await expect(provider.destroyServer("123")).resolves.toBeUndefined();
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it.each(["headers", "body", "sleep"])("bounds stalled status %s by the original wait", async (stall) => {
    vi.useFakeTimers();
    vi.spyOn(AbortSignal, "timeout").mockImplementation((ms) => {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), ms);
      return controller.signal;
    });
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.method === "POST") return Response.json({ action: { id: 1 } });
      const signal = init.signal!;
      if (stall === "sleep") {
        await new Promise(resolve => setTimeout(resolve, 119_500));
        return Response.json({ server: { status: "running" } });
      }
      if (stall === "headers") {
        return new Promise<never>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
        });
      }
      return new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason), { once: true });
        },
      }));
    });
    vi.stubGlobal("fetch", fetchMock);
    const result = expect(provider.archiveServer("123")).rejects.toThrow("hetzner_wait_for_stopped_timeout");
    await vi.advanceTimersByTimeAsync(119_999);
    expect(fetchMock.mock.calls[1]![1].signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(fetchMock.mock.calls[1]![1].signal?.aborted).toBe(true);
  });

  it("discards the body on a missing server", async () => {
    const { fetchMock, pull, cancel } = stubResponse([Buffer.from(marker)], { status: 404 });
    await expect(provider.getServerStatus("123")).resolves.toEqual({ state: "error" });
    expect(pull).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it("stops polling on the first successful transition", async () => {
    vi.useFakeTimers();
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(Response.json({ action: { id: 1 } }))
      .mockResolvedValueOnce(Response.json({ server: { status: "running" } }))
      .mockResolvedValueOnce(Response.json({ server: { status: "off" } }));
    vi.stubGlobal("fetch", fetchMock);
    const result = provider.archiveServer("123");
    await vi.advanceTimersByTimeAsync(2000);
    await result;
    expect(fetchMock).toHaveBeenCalledTimes(3);
    expect(fetchMock.mock.calls[1]![1].signal).toBe(fetchMock.mock.calls[2]![1].signal);
  });

  it("enables backup and protection when creating a server", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server: {
              id: 123,
              public_net: { ipv4: { ip: "203.0.113.10" } },
              private_net: [{ ip: "10.0.0.10" }],
            },
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ action: { id: 1, command: "enable_backup", status: "success" } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ action: { id: 2, command: "change_protection", status: "success" } }),
          { status: 201 },
        ),
      );
    vi.stubGlobal("fetch", fetchMock);

    const created = await provider.createServer(createOptions);

    expect(created).toEqual({
      providerServerId: "123",
      publicIp: "203.0.113.10",
      privateIp: "10.0.0.10",
      backupEnabled: true,
      deleteProtectionEnabled: true,
      rebuildProtectionEnabled: true,
    });
    const createCall = fetchMock.mock.calls[0];
    expect(createCall?.[0]).toBe("https://api.hetzner.cloud/v1/servers");
    const createRequest = createCall?.[1] as RequestInit | undefined;
    expect(createRequest?.method).toBe("POST");
    expect(JSON.parse(String(createRequest?.body))).toMatchObject({
      name: "nex-tenant-durable-recover",
      image: "snapshot-recovery-77",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      2,
      "https://api.hetzner.cloud/v1/servers/123/actions/enable_backup",
      expect.objectContaining({ method: "POST" }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      3,
      "https://api.hetzner.cloud/v1/servers/123/actions/change_protection",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ delete: true, rebuild: true }),
      }),
    );
  });

  it("supports archive, restore, recovery point creation, protection changes, and destroy", async () => {
    const fetchMock = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ action: { id: 1, command: "poweroff", status: "success" } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server: {
              id: 123,
              status: "off",
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ action: { id: 2, command: "poweron", status: "success" } }), {
          status: 201,
        }),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            server: {
              id: 123,
              status: "running",
            },
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            action: { id: 3, command: "create_image", status: "success" },
            image: { id: 456, type: "snapshot" },
          }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({ action: { id: 4, command: "change_protection", status: "success" } }),
          { status: 201 },
        ),
      )
      .mockResolvedValueOnce(new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", fetchMock);

    const provider = new HetznerProvider({
      apiToken: "token",
      networkId: "7",
      firewallId: "9",
      sshKeyIds: ["11"],
      snapshotId: "13",
    });

    await provider.archiveServer("123");
    await provider.restoreServer("123");
    const recoveryPoint = await provider.createRecoveryPoint("123", "Before upgrade");
    await provider.setProtection("123", { delete: false, rebuild: false });
    await provider.destroyServer("123");

    expect(recoveryPoint).toEqual({
      providerArtifactId: "456",
      captureType: "snapshot",
    });
    expect(fetchMock).toHaveBeenNthCalledWith(
      5,
      "https://api.hetzner.cloud/v1/servers/123/actions/create_image",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({
          type: "snapshot",
          description: "Before upgrade",
          labels: {
            "managed-by": "nexus-frontdoor",
            "recovery-point": "true",
          },
        }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      6,
      "https://api.hetzner.cloud/v1/servers/123/actions/change_protection",
      expect.objectContaining({
        method: "POST",
        body: JSON.stringify({ delete: false, rebuild: false }),
      }),
    );
    expect(fetchMock).toHaveBeenNthCalledWith(
      7,
      "https://api.hetzner.cloud/v1/servers/123",
      expect.objectContaining({ method: "DELETE" }),
    );
  });

  it("renders hosted trusted-token bootstrap in cloud-init", () => {
    const script = renderCloudInitScript({
      tenantId: "t-acme",
      serverId: "srv-acme",
      runtimeAuthToken: "rt-legacy",
      provisionToken: "prov-123",
      frontdoorUrl: "https://frontdoor.test",
      runtimeBundleUrl: "https://frontdoor-public.test/api/internal/hosted-runtime-bundle",
      bootstrapProgressUrl: "https://frontdoor-public.test/api/internal/bootstrap-progress",
      runtimeTokenIssuer: "https://frontdoor.test",
      runtimeTokenSecret: "frontdoor-secret-test",
      runtimeTokenActiveKid: "v1",
      bootstrapSeedYaml: 'owner:\n  name: "Owner"\n  emails:\n    - "owner@example.com"\n',
    });

    expect(script).toContain("/opt/nex/bootstrap-frontdoor.sh");
    expect(script).toContain("NEXUS_RUNTIME_TRUSTED_TOKEN_ISSUER=https://frontdoor.test");
    expect(script).toContain("NEXUS_RUNTIME_TRUSTED_TOKEN_SECRET=frontdoor-secret-test");
    expect(script).toContain("NEXUS_BOOTSTRAP_SEED_FILE=/opt/nex/config/bootstrap-seed.yml");
    expect(script).toContain('"runtimeBundleUrl": "https://frontdoor-public.test/api/internal/hosted-runtime-bundle"');
    expect(script).toContain('"bootstrapProgressUrl": "https://frontdoor-public.test/api/internal/bootstrap-progress"');
    expect(script).toContain('runtime.hostedMode = true');
    expect(script).toContain('runtime.auth.mode = "trusted_token"');
    expect(script).toContain("INIT_RETRIES=5");
    expect(script).toContain('Missing /opt/nex/state/config.json after workspace initialization');
    expect(script).toContain('aud: "nexus-runtime"');
    expect(script).toContain('Stopping any pre-started nex-runtime service before workspace initialization...');
    expect(script).toContain("systemctl disable nex-runtime 2>/dev/null || true");
    expect(script).toContain("export BOOTSTRAP_TENANT_ID BOOTSTRAP_RUNTIME_TOKEN_ISSUER BOOTSTRAP_RUNTIME_TOKEN_SECRET BOOTSTRAP_RUNTIME_TOKEN_ACTIVE_KID BOOTSTRAP_RUNTIME_SESSION_ID");
    expect(script).toContain("cat > /opt/nex/config/bootstrap-seed.yml << 'BOOTSTRAPEOF'");
    expect(script).toContain('  name: "Owner"');
    expect(script).toContain('    - "owner@example.com"');
    expect(script).toContain('RUNTIME_JWT=$(sign_runtime_token "$BOOTSTRAP_RUNTIME_SESSION_ID")');
    expect(script).toContain("systemctl enable nex-runtime");
    expect(script).toContain('curl --connect-timeout 10 --max-time 120 -fsSL -H "Authorization: Bearer ${PROVISION_TOKEN}" "$HOSTED_RUNTIME_BUNDLE_URL" -o "$RUNTIME_BUNDLE_TARBALL"');
    expect(script).toContain('curl --connect-timeout 10 --max-time 30 -s -o /dev/null -w "%{http_code}" -X POST -H "Authorization: Bearer ${PROVISION_TOKEN}"');
    expect(script).toContain('if [ -f /opt/nex/runtime/pnpm-lock.yaml ]; then');
    expect(script).toContain('HOME=/opt/nex pnpm install --prod --frozen-lockfile');
    expect(script).toContain('progress workspace_init_attempt_start "attempt=${INIT_ATTEMPT}"');
    expect(script).toContain('progress workspace_init_attempt_timeout "attempt=${INIT_ATTEMPT}"');
    expect(script).toContain('progress workspace_init_attempt_failed "attempt=${INIT_ATTEMPT} exit=${INIT_EXIT}"');
    expect(script).toContain('progress workspace_init_complete "attempt=${INIT_ATTEMPT}"');
    expect(script).toContain('die "Runtime health check timed out after ${HEALTH_TIMEOUT}s"');
    expect(script).not.toContain("exec /opt/nex/bootstrap.sh");
  });
});

describe("AwsEc2Provider", () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  const createOptions = {
    tenantId: "tenant-compliant",
    planId: "cax11",
    hostedBootstrap: {
      tenantId: "tenant-compliant",
      serverId: "srv-compliant",
      runtimeAuthToken: "rt-compliant",
      provisionToken: "prov-compliant",
      frontdoorUrl: "https://frontdoor.test",
      runtimeTokenIssuer: "https://frontdoor.test",
      runtimeTokenSecret: "secret",
    },
    imageId: "ami-recovery-1",
    serverName: "nex-tenant-compliant",
  };

  function mockCreation() {
    const send = vi.fn().mockResolvedValue({});
    const provider = new AwsEc2Provider({
      region: "us-east-2",
      subnetId: "subnet-123",
      securityGroupIds: ["sg-123"],
      amiId: "ami-123",
      instanceProfileArn: "arn:aws:iam::123456789012:instance-profile/frontdoor-runtime",
      sshKeyName: "nexus-operator",
      client: { send },
    });

    return { provider, send, destroy: vi.spyOn(provider, "destroyServer") };
  }

  const instanceId = "i-aws-1";
  const running = { InstanceId: instanceId, State: { Name: "running" } };

  function mockAllocation() {
    const mock = mockCreation();
    mock.send
      .mockResolvedValueOnce({ Instances: [{ InstanceId: instanceId }] })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});
    return mock;
  }

  it("creates arm64 instances, enables protection, and returns private addressing", async () => {
    const { provider, send, destroy } = mockAllocation();
    send.mockResolvedValueOnce({
      Reservations: [{ Instances: [{ ...running, PrivateIpAddress: "10.42.0.10" }] }],
    });

    const created = await provider.createServer(createOptions);

    expect(created).toEqual({
      providerServerId: "i-aws-1",
      publicIp: "",
      privateIp: "10.42.0.10",
      backupEnabled: false,
      deleteProtectionEnabled: true,
      rebuildProtectionEnabled: true,
    });
    const runCall = send.mock.calls[0]?.[0];
    expect(runCall?.constructor?.name).toBe("RunInstancesCommand");
    expect(runCall?.input).toMatchObject({
      ImageId: "ami-recovery-1",
      InstanceType: "t4g.medium",
      IamInstanceProfile: {
        Arn: "arn:aws:iam::123456789012:instance-profile/frontdoor-runtime",
      },
    });
    expect(send.mock.calls[1]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send.mock.calls[2]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send).toHaveBeenCalledTimes(4);
    expect(destroy).not.toHaveBeenCalled();
  });

  it("does not attempt cleanup when allocation returns no instance ID", async () => {
    const { provider, send, destroy } = mockCreation();
    send.mockResolvedValueOnce({ Instances: [{}] });

    await expect(provider.createServer(createOptions)).rejects.toThrow("aws_create_server_missing_instance_id");
    expect(send).toHaveBeenCalledTimes(1);
    expect(destroy).not.toHaveBeenCalled();
  });

  it.each([
    ["the private IP is missing", { Reservations: [{ Instances: [running] }] }],
    ["the instance is missing", { Reservations: [] }],
    ["the final describe throws", new Error("describe failed")],
  ] as const)("cleans up only the allocated instance when %s", async (_, result) => {
    const { provider, send, destroy } = mockAllocation();
    if (result instanceof Error) {
      send.mockRejectedValueOnce(result);
    } else {
      send.mockResolvedValueOnce(result);
    }
    send.mockResolvedValueOnce({ Reservations: [{ Instances: [running] }] });

    await expect(provider.createServer(createOptions)).rejects.toThrow(
      result instanceof Error ? result : "aws_create_server_missing_private_ip",
    );
    expect(destroy).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(send.mock.calls.map(([command]) => command.constructor.name)).toEqual([
      "RunInstancesCommand",
      "ModifyInstanceAttributeCommand",
      "ModifyInstanceAttributeCommand",
      "DescribeInstancesCommand",
      "DescribeInstancesCommand",
      "ModifyInstanceAttributeCommand",
      "ModifyInstanceAttributeCommand",
      "TerminateInstancesCommand",
    ]);
    expect(send.mock.calls.slice(3).map(([command]) => command.input)).toEqual([
      { InstanceIds: [instanceId] },
      { InstanceIds: [instanceId] },
      { InstanceId: instanceId, DisableApiTermination: { Value: false } },
      { InstanceId: instanceId, DisableApiStop: { Value: false } },
      { InstanceIds: [instanceId] },
    ]);
  });

  it("preserves the final describe error when cleanup also fails", async () => {
    const { provider, send, destroy } = mockAllocation();
    const original = new Error("final describe failed");
    send.mockRejectedValueOnce(original).mockRejectedValueOnce(new Error("cleanup describe failed"));

    await expect(provider.createServer(createOptions)).rejects.toBe(original);
    expect(destroy).toHaveBeenCalledExactlyOnceWith(instanceId);
    expect(send).toHaveBeenCalledTimes(5);
  });

  it("supports archive, restore, recovery points, protection changes, and destroy", async () => {
    const send = vi
      .fn()
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        ImageId: "ami-rp-1",
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({
        Reservations: [
          {
            Instances: [
              {
                InstanceId: "i-aws-1",
                State: { Name: "running" },
                PrivateIpAddress: "10.42.0.10",
              },
            ],
          },
        ],
      })
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({})
      .mockResolvedValueOnce({});

    const provider = new AwsEc2Provider({
      region: "us-east-2",
      subnetId: "subnet-123",
      securityGroupIds: ["sg-123"],
      amiId: "ami-123",
      client: { send },
    });

    await provider.archiveServer("i-aws-1");
    await provider.restoreServer("i-aws-1");
    const recoveryPoint = await provider.createRecoveryPoint("i-aws-1", "Before upgrade");
    await provider.setProtection("i-aws-1", { delete: false, rebuild: false });
    await provider.destroyServer("i-aws-1");

    expect(recoveryPoint).toEqual({
      providerArtifactId: "ami-rp-1",
      captureType: "image",
    });
    expect(send.mock.calls[0]?.[0]?.constructor?.name).toBe("StopInstancesCommand");
    expect(send.mock.calls[1]?.[0]?.constructor?.name).toBe("StartInstancesCommand");
    expect(send.mock.calls[2]?.[0]?.constructor?.name).toBe("CreateImageCommand");
    expect(send.mock.calls[3]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send.mock.calls[4]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send.mock.calls[5]?.[0]?.constructor?.name).toBe("DescribeInstancesCommand");
    expect(send.mock.calls[6]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send.mock.calls[7]?.[0]?.constructor?.name).toBe("ModifyInstanceAttributeCommand");
    expect(send.mock.calls[8]?.[0]?.constructor?.name).toBe("TerminateInstancesCommand");
  });
});
