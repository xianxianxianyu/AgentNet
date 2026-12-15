export const ERROR_CODES = Object.freeze({
  BadRequest: { status: 400, code: "BadRequest" },
  InvalidAddress: { status: 400, code: "InvalidAddress" },
  InvalidAgentId: { status: 400, code: "InvalidAgentId" },
  InvalidCliDriver: { status: 400, code: "InvalidCliDriver" },
  InvalidSandboxDriver: { status: 400, code: "InvalidSandboxDriver" },
  InvalidTenantId: { status: 400, code: "InvalidTenantId" },
  InvalidSlug: { status: 400, code: "InvalidSlug" },
  InvalidDocFile: { status: 400, code: "InvalidDocFile" },
  OAuthProviderUnserved: { status: 400, code: "OAuthProviderUnserved" },
  GoogleClientRequired: { status: 400, code: "GoogleClientRequired" },
  SessionReferenceError: { status: 400, code: "SessionReferenceError" },
  InvalidApiKey: { status: 400, code: "InvalidApiKey" },
  InvalidProviderProfile: { status: 400, code: "InvalidProviderProfile" },
  InvalidRoleSelection: { status: 400, code: "InvalidRoleSelection" },

  Unauthorized: { status: 401, code: "Unauthorized" },
  LanAuthRequired: { status: 401, code: "LanAuthRequired" },
  ReplayRejected: { status: 401, code: "ReplayRejected" },
  TailscaleHeaderRejected: { status: 401, code: "TailscaleHeaderRejected" },
  TailnetIdentityUnavailable: { status: 401, code: "TailnetIdentityUnavailable" },

  QuotaExhausted: { status: 402, code: "QuotaExhausted" },

  Forbidden: { status: 403, code: "Forbidden" },
  AdminRequired: { status: 403, code: "AdminRequired" },
  SenderSpoofRejected: { status: 403, code: "SenderSpoofRejected" },
  AgentScopeViolation: { status: 403, code: "AgentScopeViolation" },
  SuperAgentScopeViolation: { status: 403, code: "SuperAgentScopeViolation" },
  TenantScopeForbidden: { status: 403, code: "TenantScopeForbidden" },
  CrossOriginForbidden: { status: 403, code: "CrossOriginForbidden" },
  OriginShieldRejected: { status: 403, code: "OriginShieldRejected" },
  UntrustedPeer: { status: 403, code: "UntrustedPeer" },
  TailnetUserNotAllowed: { status: 403, code: "TailnetUserNotAllowed" },
  TailnetIngressRejected: { status: 403, code: "TailnetIngressRejected" },

  NotFound: { status: 404, code: "NotFound" },
  AgentNotFound: { status: 404, code: "AgentNotFound" },
  UnknownSuperAgent: { status: 404, code: "UnknownSuperAgent" },
  PeerNotFound: { status: 404, code: "PeerNotFound" },
  PublishedEndpointNotFound: { status: 404, code: "PublishedEndpointNotFound" },
  SpillNotFound: { status: 404, code: "SpillNotFound" },
  WorkerNotFound: { status: 404, code: "WorkerNotFound" },
  ProviderNotFound: { status: 404, code: "ProviderNotFound" },
  UiDisabled: { status: 404, code: "UiDisabled" },

  Conflict: { status: 409, code: "Conflict" },
  AgentAlreadyExists: { status: 409, code: "AgentAlreadyExists" },
  TenantAlreadyExists: { status: 409, code: "TenantAlreadyExists" },
  HandError: { status: 409, code: "HandError" },
  RevisionConflict: { status: 409, code: "RevisionConflict" },
  ProviderInUse: { status: 409, code: "ProviderInUse" },

  PayloadTooLarge: { status: 413, code: "PayloadTooLarge" },
  ControlLaneTooLarge: { status: 413, code: "ControlLaneTooLarge" },

  MaxHopsExceeded: { status: 422, code: "MaxHopsExceeded" },
  NoMatchingCapability: { status: 422, code: "NoMatchingCapability" },

  RateLimitExceeded: { status: 429, code: "RateLimitExceeded" },
  ConcurrencyLimitExceeded: { status: 429, code: "ConcurrencyLimitExceeded" },

  DashboardNotBuilt: { status: 503, code: "DashboardNotBuilt" },
  BucketQuotaExceeded: { status: 507, code: "BucketQuotaExceeded" },
});

export function createHttpError(statusCode, message, { code, fix, details } = {}) {
  const err = new Error(message);
  err.statusCode = statusCode;
  err.code = code || "Error";
  err.payload = {
    ok: false,
    code: err.code,
    error: message,
    ...(fix ? { fix } : {}),
    ...(details ? { details } : {}),
  };
  return err;
}
