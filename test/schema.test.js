"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const root = path.join(__dirname, "..");
const schema = JSON.parse(fs.readFileSync(path.join(root, "config.schema.json"), "utf8"));
const manifest = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));

test("manifest declares a native plugin with the connection test action", () => {
  assert.equal(manifest.name, "doimus-ohme");
  assert.equal(manifest.doimus.type, "native");
  assert.equal(manifest.doimus.test_action, "testConfig");
  assert.match(manifest.version, /^\d+\.\d+\.\d+/);
});

test("config schema requires account credentials and has advanced polling", () => {
  const props = schema.schema.properties;
  assert.deepEqual(schema.schema.required, ["email", "password"]);
  assert.equal(props.email.type, "string");
  assert.equal(props.password.type, "string");
  assert.equal(props.password.format, "password");
  assert.equal(props.pollInterval.type, "integer");
  assert.equal(props.pollInterval.default, 30);
  assert.equal(props.pollInterval.advanced, true);
  assert.equal(props.pollInterval.minimum, 10);
  assert.equal(props.pollInterval.maximum, 300);
});
