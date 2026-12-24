/**
 * metro.profile-transformer.js — the Babel transformer Metro uses when VT_PROFILE=1 (see
 * metro.profile.js). It delegates every file to the upstream React Native transformer and changes
 * two kinds of file first:
 *   - src/profiler/profile-config.ts: `PROFILE_ENABLED: boolean = false` becomes `true`;
 *   - each library entry in PATCH_RULES: one call appended that hands the module's own namespace
 *     (a self-import, complete by the end of the module body) to globalThis.__VT_PROFILER__, or
 *     queues it if the profiler is not installed yet.
 * BYTE-IDENTICAL in both apps.
 */
const upstream = require(process.env.VT_PROFILE_UPSTREAM_TRANSFORMER || "@react-native/metro-babel-transformer");
const crypto = require("crypto");
const fs = require("fs");

const PATCH_RULES = [
	[/\/@optimystic\/db-core\/dist\/src\/index\.js$/, "db-core"],
	[/\/@optimystic\/db-p2p\/dist\/src\/(index|rn)\.js$/, "db-p2p"], // rn.js: the react-native condition
	[/\/@optimystic\/quereus-plugin-optimystic\/dist\/index\.js$/, "quereus-plugin-optimystic"],
	[/\/@serfab\/cadre-core\/dist\/index\.js$/, "cadre-core"],
	[/\/@quereus\/quereus\/dist\/src\/index\.js$/, "quereus"],
	[/\/libp2p\/dist\/src\/registrar\.js$/, "libp2p-registrar"],
	[/\/libp2p\/dist\/src\/libp2p\.js$/, "libp2p-node"],
	// relays and connection limits (workflows profiler/relays.ts)
	[/\/libp2p\/dist\/src\/connection-manager\/index\.js$/, "libp2p-connmgr"],
	[/\/@libp2p\/circuit-relay-v2\/dist\/src\/transport\/reservation-store\.js$/, "relay-client"],
	[/\/packages\/vote-engine\/dist\/rn-entry\.js$/, "engine"],
	[/\/packages\/workflows\/dist\/(voter|authority)\/index\.js$/, "workflow"],
	// the phones' LevelDB (JSI, synchronous): Metro takes the package's react-native field, src/index.ts
	[/\/rn-leveldb\/(src\/index\.ts|lib\/module\/index\.js)$/, "@optimystic/rn-leveldb"],
];
const CONFIG_RE = /(^|\/)src\/profiler\/profile-config\.ts$/;
const CONFIG_OFF = "export const PROFILE_ENABLED: boolean = false;";
const CONFIG_ON = "export const PROFILE_ENABLED: boolean = true;";

function patchCall(id, basename) {
	return [
		"",
		`import * as __vtprof_ns from './${basename}';`,
		"(function () {",
		"  var g = globalThis;",
		"  var p = g.__VT_PROFILER__;",
		`  if (p && p.patchModule) p.patchModule(${JSON.stringify(id)}, __vtprof_ns);`,
		`  else (g.__VT_PROFILER_PENDING__ || (g.__VT_PROFILER_PENDING__ = [])).push([${JSON.stringify(id)}, __vtprof_ns]);`,
		"})();",
		"",
	].join("\n");
}

function profiledSource(filename, src) {
	if (process.env.VT_PROFILE !== "1") return src;
	if (CONFIG_RE.test(filename)) {
		if (!src.includes(CONFIG_OFF)) throw new Error(`metro.profile-transformer: ${filename} no longer holds "${CONFIG_OFF}"`);
		return src.replace(CONFIG_OFF, CONFIG_ON);
	}
	for (const [re, id] of PATCH_RULES) {
		if (re.test(filename)) return src + patchCall(id, filename.split("/").pop());
	}
	return src;
}

module.exports = {
	...upstream,
	transform(args) {
		return upstream.transform({ ...args, src: profiledSource(args.filename, args.src) });
	},
	getCacheKey() {
		const self = crypto.createHash("sha1").update(fs.readFileSync(__filename)).digest("hex");
		const base = typeof upstream.getCacheKey === "function" ? upstream.getCacheKey() : "";
		return `${base}:vtprof=${process.env.VT_PROFILE === "1" ? "on" : "off"}:${self}`;
	},
	profiledSource,
	PATCH_RULES,
};
