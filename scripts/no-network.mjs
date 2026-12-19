// Preloaded into every test process (and every program a test starts) by
// scripts/test.mjs. The tests talk only to servers they start on this machine; a
// connection to anywhere else would mean a test depends on, and may spend money
// at, a real service. This refuses it, so a slip fails the test that made it
// instead of passing on a developer's laptop and failing on CI.
import net from "node:net";

const THIS_MACHINE = new Set(["127.0.0.1", "localhost", "::1", "[::1]", "::ffff:127.0.0.1", "0.0.0.0", "::"]);
const connect = net.Socket.prototype.connect;

/** The host a connect call is aimed at, or null for a local socket (a path). */
function targetOf(args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  if (first !== null && typeof first === "object") {
    if (first.path) return null;
    return String(first.host ?? "localhost");
  }
  if (typeof first === "string" && !/^\d+$/.test(first)) return null; // a path
  return typeof args[1] === "string" ? args[1] : "localhost";
}

net.Socket.prototype.connect = function (...args) {
  const host = targetOf(args);
  if (host !== null && !THIS_MACHINE.has(host.toLowerCase())) {
    const error = new Error(`tests may only connect to this machine, not to ${host}`);
    error.code = "ETESTNETWORK";
    process.nextTick(() => this.destroy(error));
    return this;
  }
  return connect.apply(this, args);
};
