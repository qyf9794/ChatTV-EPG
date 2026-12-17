import { createHash } from "node:crypto";

export const PILOT_LIMITS = Object.freeze({
  maxChannels: 500,
  maxTotalRequests: 620,
  maxRequestsPerHost: 500,
  maxRequestsPerChannel: 2,
  maxApprovedHosts: 2,
  maxConcurrentRequests: 1,
  minimumRequestStartSpacingMilliseconds: 1_000,
  maxRedirects: 0,
  requestTimeoutMilliseconds: 10_000,
  maxDurationMilliseconds: 45 * 60 * 1_000,
  maxResponseBytes: 1_000_000,
  maxTotalDecodedBytes: 128 * 1024 * 1024
});

function rawBodyBytes(data) {
  if (Buffer.isBuffer(data)) return data;
  if (data instanceof ArrayBuffer) return Buffer.from(data);
  if (ArrayBuffer.isView(data)) return Buffer.from(data.buffer, data.byteOffset, data.byteLength);
  throw new Error("pilot_response_not_raw_bytes");
}

function forbiddenCredentialHeader(headers) {
  const values = typeof headers?.toJSON === "function" ? headers.toJSON() : (headers ?? {});
  const forbidden = new Set(["authorization", "cookie", "proxy-authorization", "x-api-key", "x-auth-token"]);
  return Object.keys(values).some((key) => forbidden.has(key.toLowerCase()) && Boolean(values[key]));
}

export class RequestBudget {
  constructor({ adapters, limits = PILOT_LIMITS, now = Date.now } = {}) {
    this.adapters = adapters ?? {};
    this.limits = limits;
    this.now = now;
    this.startedAt = now();
    this.active = null;
    this.totalRequests = 0;
    this.totalDecodedBytes = 0;
    this.reservedBytes = 0;
    this.unknownFailureBytesUpperBound = 0;
    this.requestsByHost = new Map();
    this.requestsByChannel = new Map();
    this.channelIdentities = new Set();
    this.statusCodes = [];
    this.errorCodes = [];
    this.redirectResponses = 0;
    this.channelMetrics = new Map();
  }

  beginChannel(candidate) {
    if (this.active) throw new Error("pilot_channel_already_active");
    const adapter = this.adapters[candidate.site];
    if (!adapter) throw new Error("pilot_adapter_not_approved");
    const identity = candidate?.externalIdentity;
    const local = candidate?.sourceLocalIdentity;
    let key;
    if (identity?.provider === "iptv-org" && identity.channelID && identity.feedID
      && candidate.xmltvChannelID === `${identity.channelID}@${identity.feedID}` && local === undefined) {
      key = JSON.stringify([identity.provider, identity.channelID, identity.feedID]);
    } else if (local?.provider === "pluto.tv" && ["us", "ca", "uk", "dk", "no", "se", "es", "it"].includes(local.market)
      && /^[a-f0-9]{24}$/u.test(local.siteID ?? "") && candidate.site === "pluto.tv"
      && candidate.siteID === local.siteID && candidate.upstreamXMLTVID === ""
      && candidate.xmltvChannelID === `source-local:pluto.tv:${local.market}:${local.siteID}` && identity === undefined) {
      key = JSON.stringify(["source-local", local.provider, local.market, local.siteID]);
    } else {
      throw new Error("pilot_identity_invalid");
    }
    if (!this.channelIdentities.has(key) && this.channelIdentities.size >= this.limits.maxChannels) {
      throw new Error("pilot_channel_count_limit");
    }
    this.channelIdentities.add(key);
    this.active = {
      candidate,
      adapter,
      key,
      requests: 0,
      decodedBytes: 0,
      reservedBytes: 0,
      responseHashes: [],
      statusCodes: [],
      responseIdentityMatched: null,
      errorCodes: []
    };
  }

  requestPolicy(config) {
    const active = this.active;
    if (!active) throw new Error("pilot_channel_scope_missing");
    const remainingMilliseconds = this.limits.maxDurationMilliseconds - (this.now() - this.startedAt);
    if (remainingMilliseconds <= 0) throw new Error("pilot_duration_limit");

    let url;
    try { url = new URL(String(config.url ?? ""), config.baseURL); }
    catch { throw new Error("pilot_request_url_invalid"); }
    if (url.protocol !== "https:" || url.username || url.password
      || (url.port && url.port !== "443")
      || url.hostname.toLowerCase() !== active.adapter.allowedHost) {
      throw new Error("pilot_request_destination_rejected");
    }
    if (String(config.method ?? "GET").toUpperCase() !== "GET"
      || (config.data !== undefined && config.data !== null && config.data !== "")) {
      throw new Error("pilot_request_shape_rejected");
    }
    if (forbiddenCredentialHeader(config.headers)) {
      throw new Error("pilot_request_credentials_rejected");
    }

    const remainingBytes = this.limits.maxTotalDecodedBytes
      - this.totalDecodedBytes - this.unknownFailureBytesUpperBound - this.reservedBytes;
    const responseCap = Math.min(this.limits.maxResponseBytes, remainingBytes);
    if (responseCap <= 0) throw new Error("pilot_total_byte_limit");
    const hostCount = this.requestsByHost.get(url.hostname) ?? 0;
    const channelRequestCount = this.requestsByChannel.get(active.key) ?? 0;
    const channelRequestLimit = active.candidate.sourceLocalIdentity
      ? Math.min(1, this.limits.maxRequestsPerChannel) : this.limits.maxRequestsPerChannel;
    if (this.totalRequests + 1 > this.limits.maxTotalRequests) throw new Error("pilot_request_limit");
    if (hostCount + 1 > this.limits.maxRequestsPerHost) throw new Error("pilot_host_request_limit");
    if (channelRequestCount + 1 > channelRequestLimit) throw new Error("pilot_channel_request_limit");
    if (this.requestsByHost.size + (hostCount === 0 ? 1 : 0) > this.limits.maxApprovedHosts) {
      throw new Error("pilot_host_count_limit");
    }

    // Apply the fence after adapter configuration has been merged. Site config
    // cannot raise byte, timeout, redirect, credential, or host limits.
    config.timeout = Math.max(1, Math.min(this.limits.requestTimeoutMilliseconds, Math.floor(remainingMilliseconds)));
    config.maxContentLength = responseCap;
    config.maxBodyLength = 0;
    config.maxRedirects = this.limits.maxRedirects;
    config.responseType = "arraybuffer";
    config.withCredentials = false;
    config.proxy = false;
    config.cache = false;
    config.validateStatus = (status) => status >= 200 && status < 300;
    config.beforeRedirect = () => { throw new Error("pilot_redirect_rejected"); };
    config.__pilotResponseCap = responseCap;
    config.__pilotReservedBytes = responseCap;

    this.totalRequests += 1;
    this.requestsByHost.set(url.hostname, hostCount + 1);
    this.requestsByChannel.set(active.key, channelRequestCount + 1);
    active.requests += 1;
    active.reservedBytes += responseCap;
    this.reservedBytes += responseCap;
    return config;
  }

  recordResponse(status, data, config) {
    const active = this.active;
    if (!active) throw new Error("pilot_channel_scope_missing");
    const bytes = rawBodyBytes(data);
    const reservation = Number(config?.__pilotReservedBytes) || 0;
    const cap = Number(config?.__pilotResponseCap) || 0;
    if (reservation > 0) {
      this.reservedBytes = Math.max(0, this.reservedBytes - reservation);
      active.reservedBytes = Math.max(0, active.reservedBytes - reservation);
      config.__pilotReservedBytes = 0;
    }
    if (bytes.byteLength > cap
      || this.totalDecodedBytes + this.unknownFailureBytesUpperBound + bytes.byteLength + this.reservedBytes
        > this.limits.maxTotalDecodedBytes) {
      this.totalDecodedBytes += bytes.byteLength;
      active.decodedBytes += bytes.byteLength;
      active.statusCodes.push(status);
      this.statusCodes.push(status);
      if (status >= 300 && status < 400) this.redirectResponses += 1;
      throw new Error("pilot_response_byte_limit");
    }
    this.totalDecodedBytes += bytes.byteLength;
    active.decodedBytes += bytes.byteLength;
    const digest = createHash("sha256").update(bytes).digest("hex");
    active.responseHashes.push(digest);
    active.statusCodes.push(status);
    if (active.candidate.sourceLocalIdentity) {
      try {
        const body = JSON.parse(bytes.toString("utf8"));
        const declaredIDs = body && typeof body === "object" && !Array.isArray(body)
          ? ["_id", "id"].filter((key) => Object.hasOwn(body, key)).map((key) => body[key]) : [];
        active.responseIdentityMatched = declaredIDs.length > 0
          && declaredIDs.every((value) => typeof value === "string" && value === active.candidate.sourceLocalIdentity.siteID);
      } catch { active.responseIdentityMatched = false; }
    }
    this.statusCodes.push(status);
    if (status >= 300 && status < 400) this.redirectResponses += 1;
    return { bytes: bytes.byteLength, sha256: digest };
  }

  recordNetworkError(error) {
    const active = this.active;
    const response = error?.response;
    if (response) {
      try {
        this.recordResponse(response.status, response.data, error.config);
      } catch (recordError) {
        const reservation = Number(error?.config?.__pilotReservedBytes) || 0;
        if (reservation > 0) {
          this.reservedBytes = Math.max(0, this.reservedBytes - reservation);
          if (active) active.reservedBytes = Math.max(0, active.reservedBytes - reservation);
          error.config.__pilotReservedBytes = 0;
          this.unknownFailureBytesUpperBound += reservation;
          if (active) active.unknownFailureBytesUpperBound = (active.unknownFailureBytesUpperBound ?? 0) + reservation;
        }
        this.errorCodes.push(recordError?.message || "pilot_response_rejected");
        if (active) active.errorCodes.push(recordError?.message || "pilot_response_rejected");
      }
    } else {
      const reservation = Number(error?.config?.__pilotReservedBytes) || 0;
      if (reservation > 0) {
        this.reservedBytes = Math.max(0, this.reservedBytes - reservation);
        if (active) active.reservedBytes = Math.max(0, active.reservedBytes - reservation);
        error.config.__pilotReservedBytes = 0;
        this.unknownFailureBytesUpperBound += reservation;
        if (active) active.unknownFailureBytesUpperBound = (active.unknownFailureBytesUpperBound ?? 0) + reservation;
      } else {
        this.unknownFailureBytesUpperBound += this.limits.maxResponseBytes;
        if (active) active.unknownFailureBytesUpperBound = (active.unknownFailureBytesUpperBound ?? 0)
          + this.limits.maxResponseBytes;
      }
      const code = error?.code || error?.name || "pilot_network_error";
      this.errorCodes.push(String(code).slice(0, 80));
      if (active) active.errorCodes.push(String(code).slice(0, 80));
    }
  }

  endChannel() {
    const active = this.active;
    if (!active) throw new Error("pilot_channel_scope_missing");
    this.active = null;
    const sourceRevision = active.responseHashes.length
      ? createHash("sha256").update(active.responseHashes.join("\n")).digest("hex")
      : null;
    const metrics = {
      requests: active.requests,
      decodedResponseBytes: active.decodedBytes,
      unknownFailedResponseBytesUpperBound: active.unknownFailureBytesUpperBound ?? 0,
      responseStatusCodes: [...active.statusCodes],
      ...(active.candidate.sourceLocalIdentity ? { responseIdentityMatched: active.responseIdentityMatched === true } : {}),
      errorCodes: [...active.errorCodes],
      sourceRevision
    };
    this.channelMetrics.set(active.key, metrics);
    return metrics;
  }

  snapshot() {
    return {
      requestAttempts: this.totalRequests,
      uniqueChannelFeedsStarted: this.channelIdentities.size,
      requestsByApprovedHost: Object.fromEntries([...this.requestsByHost].sort(([a], [b]) => a.localeCompare(b))),
      approvedHostCount: this.requestsByHost.size,
      responseStatusCodes: [...this.statusCodes],
      errorCodes: [...this.errorCodes],
      redirectResponses: this.redirectResponses,
      decodedResponseBytes: this.totalDecodedBytes,
      unknownFailedResponseBytesUpperBound: this.unknownFailureBytesUpperBound,
      budgetChargedBytes: this.totalDecodedBytes + this.unknownFailureBytesUpperBound + this.reservedBytes,
      elapsedMilliseconds: this.now() - this.startedAt,
      limits: {
        maxChannels: this.limits.maxChannels,
        maxTotalRequests: this.limits.maxTotalRequests,
        maxRequestsPerHost: this.limits.maxRequestsPerHost,
        maxRequestsPerChannelIncludingRetries: this.limits.maxRequestsPerChannel,
        maxApprovedHosts: this.limits.maxApprovedHosts,
        maxConcurrentRequests: this.limits.maxConcurrentRequests,
        minimumRequestStartSpacingMilliseconds: this.limits.minimumRequestStartSpacingMilliseconds,
        maxRedirects: this.limits.maxRedirects,
        maxResponseBytes: this.limits.maxResponseBytes,
        maxTotalDecodedBytes: this.limits.maxTotalDecodedBytes,
        requestTimeoutMilliseconds: this.limits.requestTimeoutMilliseconds,
        maxDurationMilliseconds: this.limits.maxDurationMilliseconds
      }
    };
  }
}
