"use strict";

const http = require("node:http");
const https = require("node:https");

const REQUEST_TIMEOUT_MS = 10000;
const TOKEN_MAX_AGE_MS = 45 * 60 * 1000;

// Ohme's public Firebase Web API key (embedded in the Ohme apps and ohmepy —
// a client identifier, not a user credential).
const FIREBASE_API_KEY = "AIzaSyC8ZeZngm33tpOXLpbXeKfwtyZ1WrkbdBY";
const DEFAULT_AUTH_URL = `https://www.googleapis.com/identitytoolkit/v3/relyingparty/verifyPassword?key=${FIREBASE_API_KEY}`;
const DEFAULT_REFRESH_URL = `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`;
const DEFAULT_API_BASE = "https://api.ohme.io";

function round(value, places = 1) {
  const factor = 10 ** places;
  return Math.round(value * factor) / factor;
}

function toNumber(value) {
  if (value === null || value === undefined || value === "") return null;
  if (typeof value !== "number" && typeof value !== "string") return null;
  const number = Number(value);
  return Number.isFinite(number) ? number : null;
}

class OhmeApi {
  constructor(email, password, options = {}) {
    this.email = String(email || "").trim();
    this.password = String(password || "");
    if (!this.email || !this.password) {
      throw new Error("Set the Ohme account email and password first.");
    }
    this.apiBase = options.apiBase || DEFAULT_API_BASE;
    this.authUrl = options.authUrl || DEFAULT_AUTH_URL;
    this.refreshUrl = options.refreshUrl || DEFAULT_REFRESH_URL;
    this._timeout = Number(options.timeoutMs) || REQUEST_TIMEOUT_MS;
    this._token = null;
    this._refreshToken = null;
    this._tokenBirth = 0;
  }

  _http(url, { method = "GET", headers = {}, body } = {}) {
    return new Promise((resolve, reject) => {
      const target = new URL(url);
      const lib = target.protocol === "https:" ? https : http;
      const payload = body === undefined ? null : Buffer.from(body, "utf8");
      const requestHeaders = { ...headers };
      if (payload) requestHeaders["Content-Length"] = payload.length;
      const req = lib.request(
        {
          hostname: target.hostname,
          port: target.port || undefined,
          path: `${target.pathname}${target.search}`,
          method,
          headers: requestHeaders,
        },
        (res) => {
          let text = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            text += chunk;
          });
          res.on("end", () => {
            let json;
            try {
              json = JSON.parse(text);
            } catch (_) {}
            resolve({ status: res.statusCode, text, json });
          });
        },
      );
      req.setTimeout(this._timeout, () => {
        req.destroy(new Error("Request timed out"));
      });
      req.on("error", reject);
      if (payload) req.write(payload);
      req.end();
    });
  }

  async login() {
    const body = new URLSearchParams({
      email: this.email,
      password: this.password,
      returnSecureToken: "true",
    }).toString();
    const res = await this._http(this.authUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (res.status !== 200 || !res.json || !res.json.idToken) {
      throw new Error("Ohme sign-in failed — check the account email and password");
    }
    this._token = res.json.idToken;
    this._refreshToken = res.json.refreshToken || null;
    this._tokenBirth = Date.now();
    return true;
  }

  async ensureToken() {
    if (!this._token) return this.login();
    if (Date.now() - this._tokenBirth < TOKEN_MAX_AGE_MS) return;
    if (!this._refreshToken) return this.login();

    const body = new URLSearchParams({
      grantType: "refresh_token",
      refreshToken: this._refreshToken,
    }).toString();
    const res = await this._http(this.refreshUrl, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    });
    if (res.status !== 200 || !res.json || !res.json.id_token) {
      throw new Error("Ohme session refresh failed");
    }
    this._token = res.json.id_token;
    this._refreshToken = res.json.refresh_token || this._refreshToken;
    this._tokenBirth = Date.now();
  }

  async api(method, path, { data } = {}) {
    await this.ensureToken();
    const headers = {
      Authorization: `Firebase ${this._token}`,
      "Content-Type": "application/json",
      "User-Agent": "doimus-ohme/0.1.0",
    };
    const body = data !== undefined ? JSON.stringify(data) : undefined;
    const res = await this._http(`${this.apiBase}${path}`, {
      method,
      headers,
      body,
    });
    if (res.status < 200 || res.status >= 300) {
      const error = res.json;
      const detail =
        error && typeof error === "object"
          ? error.message || error.error || error.msg
          : res.text;
      const suffix = typeof detail === "string" && detail.trim()
        ? `: ${detail.trim().slice(0, 200)}`
        : "";
      throw new Error(`Ohme API error (${res.status})${suffix}`);
    }
    return res.json !== undefined ? res.json : res.text;
  }

  async getAccount() {
    const data = await this.api("GET", "/v1/users/me/account");
    if (!data || typeof data !== "object" || Array.isArray(data)) {
      throw new Error("Unexpected Ohme account response");
    }
    return data;
  }

  async getChargeSession() {
    const resp = await this.api("GET", "/v1/chargeSessions");
    const session = Array.isArray(resp) ? resp[0] : resp;
    return session && typeof session === "object" && !Array.isArray(session)
      ? session
      : {};
  }

  async getNextSession() {
    const resp = await this.api("GET", "/v1/chargeSessions/nextSessionInfo");
    if (!resp || typeof resp !== "object") return {};
    return resp.rule && typeof resp.rule === "object" ? resp.rule : {};
  }

  async getSettings() {
    const resp = await this.api("GET", "/v1/users/me/settings");
    return resp && typeof resp === "object" && !Array.isArray(resp) ? resp : {};
  }

  async pauseCharge(sessionRef) {
    await this.api(
      "POST",
      `/v1/chargeSessions/${encodeURIComponent(sessionRef)}/stop`,
    );
  }

  async resumeCharge(sessionRef) {
    await this.api(
      "POST",
      `/v1/chargeSessions/${encodeURIComponent(sessionRef)}/resume`,
    );
  }

  async setMaxCharge(serial, enabled) {
    const flag = enabled ? "true" : "false";
    await this.api(
      "PUT",
      `/v2/charge-devices/${encodeURIComponent(serial)}/charge-sessions/active/${encodeURIComponent(serial)}/max-charge?enabled=${flag}`,
    );
  }

  async patchChargeRule(ruleId, data, { persist, recalculate } = {}) {
    const flag = (value) => (value ? "true" : "false");
    await this.api(
      "PATCH",
      `/v2/users/me/charge-rules/${encodeURIComponent(ruleId)}?persist=${flag(persist)}&recalculateSession=${flag(recalculate)}`,
      { data },
    );
  }
}

const CONNECTOR_STATUS = {
  charging: "charging",
  plugged_in: "waiting_for_ev",
  pending_approval: "waiting_for_ev",
  paused: "paused",
  finished: "idle",
  unplugged: "idle",
};

function mapOhmeData(chargeSession, nextSession, device) {
  const s = chargeSession && typeof chargeSession === "object" ? chargeSession : {};
  const next = nextSession && typeof nextSession === "object" ? nextSession : {};
  const dev = device && typeof device === "object" ? device : {};
  const hasData = Object.keys(s).length > 0;

  let status = "unknown";
  if (hasData) {
    if (s.mode === "PENDING_APPROVAL") status = "pending_approval";
    else if (s.mode === "DISCONNECTED") status = "unplugged";
    else if (s.mode === "STOPPED") status = "paused";
    else if (s.mode === "FINISHED_CHARGE") status = "finished";
    else if (s.power && toNumber(s.power.watt) > 0) status = "charging";
    else status = "plugged_in";
  }

  const inProgress =
    hasData && status !== "unplugged" && status !== "pending_approval";
  const connectorStatus = CONNECTOR_STATUS[status] || "unknown";
  const state = {
    on: hasData && status !== "paused",
    online: true,
    outlet_in_use:
      hasData && status !== "unplugged" && status !== "unknown",
    connector_status: connectorStatus,
    charge_status: status,
    charging: status === "charging",
    max_charge: hasData && s.mode === "MAX_CHARGE",
    target_soc_min: 0,
    target_soc_max: 100,
  };

  if (s.chargerStatus && typeof s.chargerStatus === "object" && s.chargerStatus.online !== undefined) {
    state.online = Boolean(s.chargerStatus.online);
  }

  const power = s.power && typeof s.power === "object" ? s.power : {};
  const watts = toNumber(power.watt);
  const amps = toNumber(power.amp);
  const volts = toNumber(power.volt);
  if (watts !== null) state.power = round(Math.max(0, watts), 1);
  if (amps !== null) state.current = round(Math.max(0, amps), 1);
  if (volts !== null) state.voltage = round(Math.max(0, volts), 1);

  let targetSoc = null;
  if (
    status === "paused" &&
    s.suspendedRule &&
    typeof s.suspendedRule === "object"
  ) {
    targetSoc = toNumber(s.suspendedRule.targetPercent);
  } else if (inProgress) {
    if (s.appliedRule && typeof s.appliedRule === "object") {
      targetSoc = toNumber(s.appliedRule.targetPercent);
    }
  } else {
    targetSoc = toNumber(next.targetPercent);
  }
  if (targetSoc !== null) state.target_soc = Math.round(targetSoc);

  let battery = null;
  if (s.car && typeof s.car === "object" && s.car.batterySoc && typeof s.car.batterySoc === "object") {
    battery = toNumber(s.car.batterySoc.percent);
  }
  if (battery === null && s.batterySoc && typeof s.batterySoc === "object") {
    battery = toNumber(s.batterySoc.percent);
  }
  if (battery !== null) state.battery_soc = Math.round(battery);

  const firmware = dev.firmwareVersion || dev.firmwareVersionLabel;
  if (typeof firmware === "string" && firmware.trim()) {
    state.firmware_version = firmware.trim();
  }
  return state;
}

module.exports = {
  OhmeApi,
  mapOhmeData,
};
