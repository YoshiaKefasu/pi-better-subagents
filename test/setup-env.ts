/**
 * setup-env.ts — `bun test` 実行時の共通環境ブート（bunfig.toml の `[test].preload`
 * から全テストファイルに先立って読み込まれる）。
 *
 * 【早帰りゲートのテスト隔離】
 * 開発機の実 `~/.pi/agent/subagents.json` に `systemOne`（実ポート）があると、早帰り
 * ゲート（既定 ON）がそれを拾って未モックの System 1 HTTP 問い合わせ → 未モックの
 * resume が走り、print-mode / notification-full-result 等の wiring テストが外部
 * ネットワーク依存でブレる（フェイクタイマー下では特にハング・未着になる）。
 *
 * ここで一律 OFF にしておけば、素の `bun test <file>` 単発実行でも環境変数を手で
 * 付けずに済む。早帰り挙動自体を試すテスト（test/early-return-guard.test.ts など）は
 * beforeEach で明示的に `setEarlyReturnDetectionEnabled(true)` を立て直すため、
 * この既定 OFF と共存できる。
 *
 * `bun run test`（package.json スクリプト）も同じ変数を前置きしているため、二重に
 * かけた結果として食い違いは生じない（どちらも "1"）。
 */
process.env.SUBAGENTS_EARLY_RETURN_DISABLED = "1";
