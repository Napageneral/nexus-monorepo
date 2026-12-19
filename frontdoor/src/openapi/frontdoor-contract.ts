export type OpenApiSchema = Record<string, unknown>;

export type FrontdoorOpenApiRoute = {
  method: "get" | "post" | "delete";
  path: string;
  operationId: string;
  summary: string;
  description?: string;
  tags: string[];
  security?: Array<Record<string, string[]>>;
  parameters?: Array<Record<string, unknown>>;
  requestBody?: {
    required?: boolean;
    content: {
      "application/json": {
        schema: OpenApiSchema;
      };
    };
  };
  responses: Record<
    string,
    {
      description: string;
      content?: {
        "application/json": {
          schema: OpenApiSchema;
        };
      };
    }
  >;
};

const okBooleanSchema: OpenApiSchema = { type: "boolean" };

const runtimeDescriptorSchema: OpenApiSchema = {
  type: "object",
  required: ["server_id", "tenant_id", "base_url", "http_base_url", "ws_url", "sse_url"],
  properties: {
    server_id: { type: "string" },
    tenant_id: { type: "string" },
    base_url: { type: "string", format: "uri" },
    http_base_url: { type: "string", format: "uri" },
    ws_url: { type: "string", format: "uri" },
    sse_url: { type: "string", format: "uri" },
  },
};

const runtimeTokenResponseSchema: OpenApiSchema = {
  type: "object",
  required: [
    "ok",
    "access_token",
    "token_type",
    "expires_in",
    "refresh_token",
    "refresh_expires_in",
    "server_id",
    "tenant_id",
    "entity_id",
    "scopes",
    "roles",
    "runtime",
  ],
  properties: {
    ok: { type: "boolean", enum: [true] },
    access_token: { type: "string" },
    token_type: { type: "string", enum: ["Bearer"] },
    expires_in: { type: "number" },
    key_id: { type: "string" },
    refresh_token: { type: "string" },
    refresh_expires_in: { type: "number" },
    server_id: { type: "string" },
    tenant_id: { type: "string" },
    entity_id: { type: "string" },
    scopes: { type: "array", items: { type: "string" } },
    roles: { type: "array", items: { type: "string" } },
    runtime: runtimeDescriptorSchema,
  },
};

const loginSuccessSchema: OpenApiSchema = {
  type: "object",
  required: [
    "ok",
    "authenticated",
    "session_id",
    "entity_id",
    "user_id",
    "roles",
    "scopes",
    "server_count",
  ],
  properties: {
    ok: { type: "boolean", enum: [true] },
    authenticated: { type: "boolean", enum: [true] },
    session_id: { type: "string" },
    tenant_id: { type: "string" },
    server_id: { type: ["string", "null"] },
    entity_id: { type: "string" },
    user_id: { type: "string" },
    roles: { type: "array", items: { type: "string" } },
    scopes: { type: "array", items: { type: "string" } },
    account_id: { type: ["string", "null"] },
    server_count: { type: "number" },
  },
};

const authMeSchema: OpenApiSchema = {
  type: "object",
  required: [
    "ok",
    "user_id",
    "username",
    "display_name",
    "roles",
    "scopes",
    "account_id",
    "server_id",
    "tenant_id",
  ],
  properties: {
    ok: { type: "boolean", enum: [true] },
    user_id: { type: "string" },
    username: { type: "string" },
    display_name: { type: "string" },
    email: { type: ["string", "null"] },
    roles: { type: "array", items: { type: "string" } },
    scopes: { type: "array", items: { type: "string" } },
    account_id: { type: ["string", "null"] },
    server_id: { type: ["string", "null"] },
    tenant_id: { type: ["string", "null"] },
  },
};

const appsCatalogSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "items"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["app_id", "display_name", "installed_on"],
        properties: {
          app_id: { type: "string" },
          display_name: { type: "string" },
          tagline: { type: ["string", "null"] },
          accent_color: { type: ["string", "null"] },
          homepage_url: { type: ["string", "null"] },
          latest_version: { type: ["string", "null"] },
          installed_on: { type: "array", items: { type: "string" } },
        },
      },
    },
  },
};

const adaptersCatalogSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "items"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    items: {
      type: "array",
      items: {
        type: "object",
        required: ["adapter_id", "display_name", "latest_version", "release_id"],
        properties: {
          adapter_id: { type: "string" },
          display_name: { type: "string" },
          description: { type: ["string", "null"] },
          latest_version: { type: "string" },
          release_id: { type: "string" },
        },
      },
    },
  },
};

const serverPayloadSchema: OpenApiSchema = {
  type: "object",
  required: [
    "server_id",
    "display_name",
    "generated_name",
    "account_id",
    "status",
    "plan",
    "runtime_public_base_url",
    "backup_enabled",
    "delete_protection_enabled",
    "rebuild_protection_enabled",
    "archived_at",
    "destroyed_at",
    "last_recovered_at",
    "active_recovery_point_id",
    "installed_app_ids",
    "installed_apps",
  ],
  properties: {
    server_id: { type: "string" },
    display_name: { type: "string" },
    generated_name: { type: "string" },
    account_id: { type: "string" },
    status: { type: "string" },
    plan: { type: "string" },
    runtime_public_base_url: { type: "string", format: "uri" },
    backup_enabled: { type: "boolean" },
    delete_protection_enabled: { type: "boolean" },
    rebuild_protection_enabled: { type: "boolean" },
    archived_at: { type: ["string", "null"] },
    destroyed_at: { type: ["string", "null"] },
    last_recovered_at: { type: ["string", "null"] },
    active_recovery_point_id: { type: ["string", "null"] },
    installed_app_ids: { type: "array", items: { type: "string" } },
    installed_apps: {
      type: "array",
      items: {
        type: "object",
        required: ["app_id", "status", "version", "installed_at"],
        properties: {
          app_id: { type: "string" },
          status: { type: "string" },
          version: { type: ["string", "null"] },
          installed_at: { type: ["string", "null"] },
        },
      },
    },
  },
};

const serverResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server: serverPayloadSchema,
  },
};

const installStatusSchema: OpenApiSchema = {
  type: "object",
  required: [
    "ok",
    "server_id",
    "app_id",
    "entitlement_status",
    "install_status",
    "entry_path",
    "last_error",
  ],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    app_id: { type: "string" },
    entitlement_status: { type: "string" },
    install_status: { type: "string" },
    entry_path: { type: "string" },
    last_error: { type: ["string", "null"] },
  },
};

const installResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server_id", "app_id", "install_status", "entry_path", "version"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    app_id: { type: "string" },
    install_status: { type: "string" },
    entry_path: { type: "string" },
    version: { type: "string" },
  },
};

const upgradeResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server_id", "install_status", "version"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    app_id: { type: "string" },
    adapter_id: { type: "string" },
    install_status: { type: "string" },
    version: { type: "string" },
  },
};

const uninstallResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server_id", "install_status"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    app_id: { type: "string" },
    adapter_id: { type: "string" },
    install_status: { type: "string" },
  },
};

const adapterInstallStatusSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server_id", "adapter_id", "install_status", "desired_version", "active_version", "last_error"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    adapter_id: { type: "string" },
    install_status: { type: "string" },
    desired_version: { type: ["string", "null"] },
    active_version: { type: ["string", "null"] },
    last_error: { type: ["string", "null"] },
  },
};

const adapterInstallResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "server_id", "adapter_id", "install_status", "version"],
  properties: {
    ok: { type: "boolean", enum: [true] },
    server_id: { type: "string" },
    adapter_id: { type: "string" },
    install_status: { type: "string" },
    version: { type: "string" },
  },
};

const errorResponseSchema: OpenApiSchema = {
  type: "object",
  required: ["ok", "error"],
  properties: {
    ok: okBooleanSchema,
    error: { type: "string" },
    detail: { type: ["string", "null"] },
    server_count: { type: "number" },
  },
};

function frontdoorPathParameter(name: string) {
  return { name, in: "path", required: true, schema: { type: "string" } };
}

function frontdoorErrorResponse(description: string) {
  return jsonResponse(description, errorResponseSchema);
}

function jsonResponse(description: string, schema: OpenApiSchema) {
  return { description, content: { "application/json": { schema } } };
}

function stringBody(required: string[], optional: string[] = []) {
  const properties = Object.fromEntries([...required, ...optional].map(name => [name, { type: "string" }]));
  const schema = required.length ? { type: "object", required, properties } : { type: "object", properties };
  return { required: required.length > 0, content: { "application/json": { schema } } };
}

function revokedResponse(description: string) {
  return jsonResponse(description, { type: "object", required: ["ok"], properties: { ok: okBooleanSchema } });
}

export const frontdoorOpenApiRoutes: FrontdoorOpenApiRoute[] = [
  {
    method: "post",
    path: "/api/auth/login",
    operationId: "frontdoor.auth.login",
    summary: "Authenticate a frontdoor user session",
    tags: ["Auth"],
    requestBody: stringBody(["username", "password"]),
    responses: {
      "200": jsonResponse("Authenticated session details", loginSuccessSchema),
      "401": frontdoorErrorResponse("Invalid credentials"),
      "429": frontdoorErrorResponse("Login rate limited"),
    },
  },
  {
    method: "get",
    path: "/api/auth/me",
    operationId: "frontdoor.auth.me",
    summary: "Return the authenticated frontdoor user context",
    tags: ["Auth"],
    security: [{ cookieSession: [] }],
    responses: {
      "200": jsonResponse("Authenticated user context", authMeSchema),
      "401": frontdoorErrorResponse("Not authenticated"),
    },
  },
  {
    method: "get",
    path: "/api/apps/catalog",
    operationId: "frontdoor.apps.catalog",
    summary: "List installable apps from the frontdoor product catalog",
    tags: ["Apps"],
    responses: {
      "200": jsonResponse("App catalog", appsCatalogSchema),
    },
  },
  {
    method: "get",
    path: "/api/adapters/catalog",
    operationId: "frontdoor.adapters.catalog",
    summary: "List published adapters from the frontdoor package registry",
    tags: ["Adapters"],
    responses: {
      "200": jsonResponse("Published adapter catalog", adaptersCatalogSchema),
    },
  },
  {
    method: "post",
    path: "/api/runtime/token",
    operationId: "frontdoor.runtime.token.issue",
    summary: "Mint a runtime access token for the active server context",
    tags: ["Runtime"],
    security: [{ cookieSession: [] }],
    requestBody: stringBody([], ["client_id", "server_id"]),
    responses: {
      "200": jsonResponse("Runtime access token response", runtimeTokenResponseSchema),
      "401": frontdoorErrorResponse("Not authenticated"),
      "400": frontdoorErrorResponse("Invalid server context"),
    },
  },
  {
    method: "post",
    path: "/api/runtime/token/refresh",
    operationId: "frontdoor.runtime.token.refresh",
    summary: "Refresh a runtime access token using a refresh token",
    tags: ["Runtime"],
    requestBody: stringBody(["refresh_token"], ["client_id", "server_id"]),
    responses: {
      "200": jsonResponse("Refreshed runtime token response", runtimeTokenResponseSchema),
      "400": frontdoorErrorResponse("Invalid request"),
      "401": frontdoorErrorResponse("Invalid refresh token"),
    },
  },
  {
    method: "post",
    path: "/api/runtime/token/revoke",
    operationId: "frontdoor.runtime.token.revoke",
    summary: "Revoke a runtime refresh token",
    tags: ["Runtime"],
    requestBody: stringBody(["refresh_token"]),
    responses: {
      "200": revokedResponse("Refresh token revoked"),
      "404": revokedResponse("Refresh token not found"),
    },
  },
  {
    method: "get",
    path: "/api/servers/{serverId}",
    operationId: "frontdoor.servers.get",
    summary: "Get one hosted server and installed app state",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId")],
    responses: {
      "200": jsonResponse("Server details", serverResponseSchema),
      "401": frontdoorErrorResponse("Not authenticated"),
      "400": frontdoorErrorResponse("Missing server id"),
    },
  },
  {
    method: "get",
    path: "/api/servers/{serverId}/apps/{appId}/install-status",
    operationId: "frontdoor.servers.apps.installStatus",
    summary: "Get app entitlement and install status for a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("appId")],
    responses: {
      "200": jsonResponse("Install status", installStatusSchema),
      "401": frontdoorErrorResponse("Not authenticated"),
      "400": frontdoorErrorResponse("Invalid request"),
    },
  },
  {
    method: "post",
    path: "/api/servers/{serverId}/apps/{appId}/install",
    operationId: "frontdoor.servers.apps.install",
    summary: "Install an app on a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("appId")],
    responses: {
      "200": jsonResponse("App install result", installResponseSchema),
      "403": frontdoorErrorResponse("Install blocked by entitlement or access policy"),
      "401": frontdoorErrorResponse("Not authenticated"),
      "400": frontdoorErrorResponse("Invalid install request"),
      "404": frontdoorErrorResponse("App not found"),
    },
  },
  {
    method: "post",
    path: "/api/servers/{serverId}/apps/{appId}/upgrade",
    operationId: "frontdoor.servers.apps.upgrade",
    summary: "Upgrade an installed app on a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("appId")],
    requestBody: stringBody(["target_version"]),
    responses: {
      "200": jsonResponse("App upgrade result", upgradeResponseSchema),
      "400": frontdoorErrorResponse("Invalid upgrade request"),
      "401": frontdoorErrorResponse("Not authenticated"),
      "404": frontdoorErrorResponse("App not found"),
    },
  },
  {
    method: "delete",
    path: "/api/servers/{serverId}/apps/{appId}/install",
    operationId: "frontdoor.servers.apps.uninstall",
    summary: "Uninstall an app from a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("appId")],
    responses: {
      "200": jsonResponse("App uninstall result", uninstallResponseSchema),
      "400": frontdoorErrorResponse("Invalid uninstall request"),
      "401": frontdoorErrorResponse("Not authenticated"),
    },
  },
  {
    method: "get",
    path: "/api/servers/{serverId}/adapters/{adapterId}/install-status",
    operationId: "frontdoor.servers.adapters.installStatus",
    summary: "Get adapter install status for a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("adapterId")],
    responses: {
      "200": jsonResponse("Adapter install status", adapterInstallStatusSchema),
      "400": frontdoorErrorResponse("Invalid install status request"),
      "401": frontdoorErrorResponse("Not authenticated"),
    },
  },
  {
    method: "post",
    path: "/api/servers/{serverId}/adapters/{adapterId}/install",
    operationId: "frontdoor.servers.adapters.install",
    summary: "Install an adapter on a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("adapterId")],
    requestBody: stringBody(["version"]),
    responses: {
      "200": jsonResponse("Adapter install result", adapterInstallResponseSchema),
      "400": frontdoorErrorResponse("Invalid install request"),
      "401": frontdoorErrorResponse("Not authenticated"),
      "404": frontdoorErrorResponse("Adapter not found"),
    },
  },
  {
    method: "post",
    path: "/api/servers/{serverId}/adapters/{adapterId}/upgrade",
    operationId: "frontdoor.servers.adapters.upgrade",
    summary: "Upgrade an installed adapter on a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("adapterId")],
    requestBody: stringBody(["target_version"]),
    responses: {
      "200": jsonResponse("Adapter upgrade result", upgradeResponseSchema),
      "400": frontdoorErrorResponse("Invalid upgrade request"),
      "401": frontdoorErrorResponse("Not authenticated"),
      "404": frontdoorErrorResponse("Adapter not found"),
    },
  },
  {
    method: "delete",
    path: "/api/servers/{serverId}/adapters/{adapterId}/install",
    operationId: "frontdoor.servers.adapters.uninstall",
    summary: "Uninstall an adapter from a hosted server",
    tags: ["Servers"],
    security: [{ cookieSession: [] }],
    parameters: [frontdoorPathParameter("serverId"), frontdoorPathParameter("adapterId")],
    responses: {
      "200": jsonResponse("Adapter uninstall result", uninstallResponseSchema),
      "400": frontdoorErrorResponse("Invalid uninstall request"),
      "401": frontdoorErrorResponse("Not authenticated"),
    },
  },
];
