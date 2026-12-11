/**
 * 外部プラグインのブラウザークライアントをビルドする tsdown 設定
 *
 * deepseek-harness の
 * packages/client/tsdown.client.ts にある `clientConfig` と同様に、バンドルは
 * `window.__ModuleLoader__.load({id, factory})` を呼び出し、渡された `require` を通じて
 * シェルのモジュールテーブルから外部依存を読み込む
 *
 * 同じ設定で Node.js 側の
 * dist/index.js も生成する
 *
 * `tsc` が生成した型宣言を消さないよう、`clean` は無効にする
 *
 * @packageDocumentation
 */
import { defineConfig } from "tsdown";

/**
 * シェルのモジュールテーブルから読み込める外部依存
 *
 * 通常どおりにインポートし、
 * バンドルには `require()` 呼び出しとして残す
 *
 * それ以外の依存はバンドルに含める
 */
const CLIENT_EXTERNALS: readonly string[] = [
	"react",
	"react/jsx-runtime",
	"react-dom",
	"react-dom/client",
	"@deepseek-ai/cordis",
	"@deepseek-ai/dsh-client-ui-slots",
	"@deepseek-ai/dsh-client-ui-primitives",
];

/**
 * シェルのモジュールテーブルのキーはサブパスなしのパッケージ ID
 *
 * `require` は指定子を
 * そのまま検索するため、`/client` を付けると読み込み時に "missed the module table" が
 * 発生し、プラグイン全体がマウントされない
 *
 * ソースでは型とテストで解決できる
 * `/client` をインポートし、バンドルではテーブルに登録された ID を使う
 */
const PLATFORM_ALIASES: Readonly<Record<string, string>> = {
	"@deepseek-ai/dsh-client-ui-primitives/client":
		"@deepseek-ai/dsh-client-ui-primitives",
};

/**
 * ブラウザーで動作し、`Symbol`、`instanceof`、シングルトンの状態など、実行時に
 * 共有すべき同一性を持たない通信形式や型の定義
 *
 * クライアントバンドルに含められる
 */
const INLINE_SAFE = /^@deepseek-ai\/dsh-(session|llm|tools|brand)(\/|$)/;

/** ブラウザーバンドルに含めるフレームワークの汎用ライブラリ */
const VENDORED_LIBRARY = /^@deepseek-ai\/(cosmokit|schemastery)(\/|$)/;

/** 実行時の同一性を共有する必要がない、生成済みの記述子とコーデック */
const GENERATED_REMOTE = /^@deepseek-ai\/dsh-[a-z0-9]+(?:-[a-z0-9]+)*\/remote$/;

const client = defineConfig({
	name: "dsh-plugin-subscriptions/client",
	entry: { client: "src/client/index.ts" },
	// Single dist/ artifact dir shared with the node half and tsc declarations;
	// entryFileNames pins the bundle at exactly dist/client.js.
	outDir: "dist",
	format: "cjs",
	platform: "browser",
	// Types ship from tsc (dist/client/index.d.ts); dts here would wrap the
	// banner/footer into .d.cts and break parsing.
	dts: false,
	sourcemap: true,
	clean: false,
	external: [...CLIENT_EXTERNALS],
	// tsdown auto-externalizes package dependencies; anything NOT in the
	// loader module table must inline instead. A require() the table cannot
	// answer is a guaranteed runtime throw.
	noExternal: (id: string) =>
		CLIENT_EXTERNALS.includes(id) ? undefined : true,
	define: {
		"process.env.NODE_ENV": JSON.stringify("production"),
		"import.meta.env.MODE": JSON.stringify("production"),
		"import.meta.env": JSON.stringify({ MODE: "production" }),
	},
	plugins: [
		{
			// Bundle purity gate: platform module-table entries stay external,
			// inline-safe wire layers and vendored libraries inline, and every other
			// @deepseek-ai value import is a build error — it would either inline a
			// duplicate runtime instance or require a specifier the frozen module
			// table cannot answer. Type-only imports are erased and never reach here.
			name: "dsh-client-bundle-purity",
			resolveId(source: string) {
				if (!source.startsWith("@deepseek-ai/")) {
					return null;
				}
				const alias = PLATFORM_ALIASES[source];
				if (alias !== undefined) {
					return { id: alias, external: true };
				}
				if (CLIENT_EXTERNALS.includes(source)) {
					return null; // platform module: external wins
				}
				if (VENDORED_LIBRARY.test(source)) {
					return null; // vendored library: inline, no shared identity
				}
				if (INLINE_SAFE.test(source) || GENERATED_REMOTE.test(source)) {
					return null; // wire contribution: inline is the point
				}
				throw new Error(
					`client bundle purity: "${source}" is not a platform module (CLIENT_EXTERNALS), an inline-safe wire layer, or a generated /remote contribution — ` +
						"cross-plugin value imports are forbidden; collaborate through cordis services (type-only imports are erased and never reach this gate)",
				);
			},
		},
	],
	outputOptions: {
		entryFileNames: "client.js",
		banner:
			'window.__ModuleLoader__.load({ id: "dsh-plugin-subscriptions", factory: (require) => {',
		footer: "return module.exports; } });",
		intro: "var module = { exports: {} }; var exports = module.exports;",
	},
});

const node = defineConfig({
	name: "dsh-plugin-subscriptions",
	entry: { index: "src/index.ts" },
	outDir: "dist",
	format: ["esm"],
	platform: "node",
	target: "es2024",
	fixedExtension: false,
	dts: false,
	clean: false,
});

export default [node, client].flat();
