"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const { OhmeApi, mapOhmeData } = require("../ohme-api");

function makeToken(userId) {
  const header = Buffer.from(JSON.stringify({ alg: "none" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({ user_id: userId })).toString("base64url");
  return `${header}.${payload}.sig`;
}

const TOKEN_1 = makeToken("user-1");
const TOKEN_2 = makeToken("user-2");

const ACCOUNT = {
  chargeDevices: [
    {
      id: "OHM123",
      modelTypeDisplayName: "Ohme Home Pro",
      firmwareVersionLabel: "1.2.3",
    },
  ],
  cars: [],
  userSettings: { chargeSettings: [{ enabled: false }] },
};

const SESSION = {
  mode: "SMART_CHARGE",
  power: { watt: 3680, amp: 16, volt: 230 },
  batterySoc: { percent: 55 },
  appliedRule: { id: "rule1", targetPercent: 80 },
  suspendedRule: null,
  sessionId: "sess1",
  chargerStatus: { online: true },
};

const NEXT_RULE = { id: "rule2", targetPercent: 70 };

test("mapOhmeData maps a charging session", () => {
  const state = mapOhmeData(SESSION, NEXT_RULE, { firmwareVersion: "1.2.3" });
  assert.equal(state.on, true);
  assert.equal(state.online, true);
  assert.equal(state.charging, true);
  assert.equal(state.connector_status, "charging");
  assert.equal(state.charge_status, "charging");
  assert.equal(state.outlet_in_use, true);
  assert.equal(state.max_charge, false);
  assert.equal(state.power, 3680);
  assert.equal(state.current, 16);
  assert.equal(state.voltage, 230);
  assert.equal(state.battery_soc, 55);
  assert.equal(state.target_soc, 80);
  assert.equal(state.target_soc_min, 0);
  assert.equal(state.target_soc_max, 100);
  assert.equal(state.firmware_version, "1.2.3");
});

test("mapOhmeData maps Ohme session modes and statuses", () => {
  const plugged = mapOhmeData(
    { mode: "SMART_CHARGE", power: { watt: 0 }, appliedRule: { targetPercent: 80 } },
    NEXT_RULE,
  );
  assert.equal(plugged.charge_status, "plugged_in");
  assert.equal(plugged.connector_status, "waiting_for_ev");
  assert.equal(plugged.on, true);
  assert.equal(plugged.outlet_in_use, true);

  const paused = mapOhmeData(
    { mode: "STOPPED", suspendedRule: { targetPercent: 75 } },
    NEXT_RULE,
  );
  assert.equal(paused.charge_status, "paused");
  assert.equal(paused.connector_status, "paused");
  assert.equal(paused.on, false);
  assert.equal(paused.target_soc, 75);

  const pausedApplied = mapOhmeData(
    { mode: "STOPPED", appliedRule: { targetPercent: 80 } },
    NEXT_RULE,
  );
  assert.equal(pausedApplied.target_soc, 80);

  const unplugged = mapOhmeData({ mode: "DISCONNECTED" }, NEXT_RULE);
  assert.equal(unplugged.charge_status, "unplugged");
  assert.equal(unplugged.connector_status, "idle");
  assert.equal(unplugged.on, true);
  assert.equal(unplugged.outlet_in_use, false);
  assert.equal(unplugged.target_soc, 70);

  const pending = mapOhmeData(
    { mode: "PENDING_APPROVAL", appliedRule: { targetPercent: 60 } },
    NEXT_RULE,
  );
  assert.equal(pending.charge_status, "pending_approval");
  assert.equal(pending.connector_status, "waiting_for_ev");
  assert.equal(pending.outlet_in_use, true);
  assert.equal(pending.target_soc, 70);

  const finished = mapOhmeData(
    { mode: "FINISHED_CHARGE", appliedRule: { targetPercent: 90 } },
    NEXT_RULE,
  );
  assert.equal(finished.charge_status, "finished");
  assert.equal(finished.connector_status, "idle");
  assert.equal(finished.outlet_in_use, true);
  assert.equal(finished.target_soc, 90);

  const max = mapOhmeData({ mode: "MAX_CHARGE", power: { watt: 0 } }, NEXT_RULE);
  assert.equal(max.max_charge, true);
  assert.equal(max.charge_status, "plugged_in");
});

test("mapOhmeData handles battery, online flag and sparse data", () => {
  const fromCar = mapOhmeData(
    {
      ...SESSION,
      car: { batterySoc: { percent: 42 } },
      batterySoc: { percent: 55 },
      chargerStatus: { online: false },
    },
    NEXT_RULE,
  );
  assert.equal(fromCar.battery_soc, 42);
  assert.equal(fromCar.online, false);

  const sparse = mapOhmeData({}, {}, {});
  assert.equal(sparse.connector_status, "unknown");
  assert.equal(sparse.charge_status, "unknown");
  assert.equal(sparse.on, false);
  assert.equal(sparse.outlet_in_use, false);
  assert.equal(sparse.battery_soc, undefined);
  assert.equal(sparse.target_soc, undefined);
  assert.equal(sparse.target_soc_min, 0);
  assert.equal(sparse.target_soc_max, 100);
});

function startMockOhme() {
  const records = {
    auth: [],
    refresh: [],
    authHeaders: [],
    pause: [],
    resume: [],
    maxCharge: [],
    patch: [],
  };
  const server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => {
      body += chunk;
    });
    req.on("end", () => {
      const url = req.url;
      if (req.headers.authorization) {
        records.authHeaders.push(req.headers.authorization);
      }
      if (url === "/verifyPassword" && req.method === "POST") {
        records.auth.push(body);
        const form = new URLSearchParams(body);
        if (form.get("password") === "good") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(JSON.stringify({ idToken: TOKEN_1, refreshToken: "refresh-1" }));
        } else {
          res.writeHead(400, { "content-type": "application/json" });
          res.end(JSON.stringify({ error: { message: "INVALID_PASSWORD" } }));
        }
      } else if (url === "/token" && req.method === "POST") {
        records.refresh.push(body);
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ id_token: TOKEN_2, refresh_token: "refresh-2" }));
      } else if (url === "/v1/users/me/account" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify(ACCOUNT));
      } else if (url === "/v1/chargeSessions" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify([SESSION]));
      } else if (url === "/v1/chargeSessions/nextSessionInfo" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ rule: NEXT_RULE }));
      } else if (url === "/v1/users/me/settings" && req.method === "GET") {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ chargeRuleConfigType: "CHARGE_RULES_SETTABLE" }));
      } else if (url === "/v1/chargeSessions/sess1/stop" && req.method === "POST") {
        records.pause.push(url);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("OK");
      } else if (url === "/v1/chargeSessions/sess1/resume" && req.method === "POST") {
        records.resume.push(url);
        res.writeHead(200, { "content-type": "text/plain" });
        res.end("OK");
      } else if (
        url === "/v2/charge-devices/OHM123/charge-sessions/active/OHM123/max-charge?enabled=true" &&
        req.method === "PUT"
      ) {
        records.maxCharge.push(url);
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      } else if (
        url === "/v2/users/me/charge-rules/rule1?persist=true&recalculateSession=true" &&
        req.method === "PATCH"
      ) {
        records.patch.push({ url, body });
        res.writeHead(200, { "content-type": "application/json" });
        res.end("{}");
      } else {
        res.writeHead(404, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "Not found" }));
      }
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () => {
      resolve({ server, records, port: server.address().port });
    });
  });
}

test("OhmeApi authenticates and calls the Ohme API", async () => {
  const mock = await startMockOhme();
  const base = `http://127.0.0.1:${mock.port}`;
  const api = new OhmeApi("user@example.com", "good", {
    authUrl: `${base}/verifyPassword`,
    refreshUrl: `${base}/token`,
    apiBase: base,
    timeoutMs: 2000,
  });
  try {
    await api.login();
    assert.match(mock.records.auth[0], /email=user%40example\.com/);
    assert.match(mock.records.auth[0], /returnSecureToken=true/);

    const account = await api.getAccount();
    assert.equal(account.chargeDevices[0].id, "OHM123");
    const session = await api.getChargeSession();
    assert.equal(session.sessionId, "sess1");
    const next = await api.getNextSession();
    assert.equal(next.id, "rule2");
    const settings = await api.getSettings();
    assert.equal(settings.chargeRuleConfigType, "CHARGE_RULES_SETTABLE");

    await api.pauseCharge("sess1");
    await api.resumeCharge("sess1");
    await api.setMaxCharge("OHM123", true);
    await api.patchChargeRule("rule1", { targetPercent: 80 }, { persist: true, recalculate: true });
    assert.equal(mock.records.pause.length, 1);
    assert.equal(mock.records.resume.length, 1);
    assert.equal(mock.records.maxCharge.length, 1);
    assert.deepEqual(JSON.parse(mock.records.patch[0].body), { targetPercent: 80 });

    await assert.rejects(() => api.api("GET", "/missing"), /Ohme API error \(404\)/);

    api._tokenBirth = Date.now() - 3000000;
    await api.getSettings();
    assert.equal(mock.records.refresh.length, 1);
    assert.match(mock.records.refresh[0], /grantType=refresh_token/);
    assert.equal(mock.records.authHeaders.at(-1), `Firebase ${TOKEN_2}`);
  } finally {
    mock.server.close();
  }
});

test("OhmeApi rejects bad credentials and missing config", async () => {
  const mock = await startMockOhme();
  const base = `http://127.0.0.1:${mock.port}`;
  try {
    const api = new OhmeApi("user@example.com", "bad", {
      authUrl: `${base}/verifyPassword`,
      refreshUrl: `${base}/token`,
      apiBase: base,
      timeoutMs: 2000,
    });
    await assert.rejects(() => api.login(), /sign-in failed/);
  } finally {
    mock.server.close();
  }
  assert.throws(() => new OhmeApi("", ""), /email and password first/);
});
