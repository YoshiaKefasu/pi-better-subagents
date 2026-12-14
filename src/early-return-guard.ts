/**
 * early-return-guard.ts — サブエージェントの「早帰り判定ゲート」（System 1 一本化）。
 *
 * 仕様図の位置関係:
 *
 *   サブエージェント終わったメッセージ → 親へ通知出す前に
 *        │
 *        ▼
 *   【システムワン判定】これは終わったか？質問・確認か？それとも未完遂の早帰りか？
 *        ├─ 終わった（DONE）→ そのまま通常の通知を親へ告知（Pass）
 *        ├─ 質問・確認（QUESTION）→ 自動 Steer はしない。親へ通知して回答を待つ
 *        └─ 未完遂（INCOMPLETE）→ 自動 Steer「進めてください」（EarlyReturn）
 *
 * ## アーキテクチャ: ルール全廃 → System 1 一本化
 *
 * 旧実装は正規表現ヒューリスティック（QUESTION_PATTERNS / DECLARATION_PATTERNS /
 * TOOL_ERROR_PATTERNS …）で判定していたが、自然言語の揺れに弱く誤爆が絶えなかった
 * （「確認します」を未完遂と誤判定、「完了しました。よろしいですか」を質問と誤判定…）。
 *
 * 新実装は**判定をすべてローカルの System 1 分類器（dennou-systemone / Jev・Laya
 * プロトコル）へ一本化**する。泥縄の正規表現は全廃。子エージェントの直近状態
 * （指示・直近のツール結果・最終メッセージ）を System 1 に送り、0.05 秒の直感判定で
 * DONE / QUESTION / INCOMPLETE の 3 分岐を決める。
 *
 * ## フェイルセーフ（fail-open 最優先）
 *
 * System 1 は「親を煩わせない」ための最適化であって、正しさの保証ではない。だから
 * 何かうまくいかないときは**親へ通常通知（pass）**に倒れる。ハングさせない:
 *   - 設定未定義 / 不正 → 判定せず pass（System 1 を使わない）。
 *   - 通信失敗 / 5xx / タイムアウト → pass。
 *   - レスポンスの 解釈不能 → pass。
 *   - ユーザー明示中断（aborted / stopped）は判定前に index.ts 側で弾かれる。
 *
 * ## 設定駆動
 *
 * エンドポイント / モデル / API キー / タイムアウトはすべて `subagents.json` の
 * `systemOne` ブロックから読む（{@link getSystemOneConfig}）。コード内への秘密情報
 * や固定 URL のハードコードは**一切ない**。未設定なら System 1 に問い合わせず pass。
 */

/** User-supplied System 1 classifier connection settings (subset of settings). */
export interface SystemOneConfig {
  endpoint?: string;
  model?: string;
  apiKey?: string;
  timeoutMs?: number;
}

/**
 * Live System 1 config holder. settings.ts pushes the loaded `systemOne` block
 * in here (guard → settings is NOT an import — settings imports from guard, the
 * one-directional arrangement). Kept here rather than in settings because
 * agent-manager.ts (and therefore many unit tests that mock only a sliver of
 * pi-coding-agent) imports guard transitively; a guard → settings edge would
 * drag agent-types.ts (which runs `createCodingTools(".")` at module load) into
 * those tests' minimal mock and break their module init.
 */
let systemOneConfig: SystemOneConfig | undefined;

/** Read the live System 1 classifier connection settings (undefined = classifier disabled). */
export function getSystemOneConfig(): SystemOneConfig | undefined { return systemOneConfig; }
/** Override the System 1 classifier connection settings at runtime (tests / live reload). */
export function setSystemOneConfig(c: SystemOneConfig | undefined): void { systemOneConfig = c; }

/** Default per-request timeout for the System 1 classifier (fail-open past this). */
export const DEFAULT_SYSTEM_ONE_TIMEOUT_MS = 3000;

/** 判定の結論。3分岐：完了 / 質問・確認 / 未完遂・早帰り。 */
export type EarlyReturnVerdict = "pass" | "question" | "early-return";

/** 判定の理由（親通知・ログ・テスト用の機械可読なタグ）。 */
export type EarlyReturnReason =
  | "ask-user-pending"
  | "empty-final-turn"
  | "system-one"
  | "system-one-unavailable"
  | "system-one-low-confidence";

export interface EarlyReturnJudgement {
  verdict: EarlyReturnVerdict;
  reason: EarlyReturnReason;
  /** 人間可読な説明（親通知やログに載せる）。 */
  detail: string;
}

/** 自動 Steer 再送の既定上限。無限ループ防止（設定で上書き可）。実体は settings.ts に置く。 */

/** 自動 Steer の再送を促す本文。親の手を煩わせず子に続行させる。 */
export const EARLY_RETURN_STEER_PROMPT =
  "出来ましたか？まだ完成されないタスクあれば進めてください。完了した場合は詳細な報告をお願いします。";

/** 上限到達時に親へフォールスルーさせるときの前置き。 */
export function buildEarlyReturnExhaustedNote(count: number, detail: string): string {
  return `【早帰り検知（上限到達）】未完遂の早帰りを ${count} 回検知して自動で続行させましたが、まだ完了していません。以降の再送は停止します — 親で判断してください。\n${detail}`;
}

/** 判定に必要な最小のセッション像。実 `AgentSession` もこの部分型として受け付ける。 */
export interface EarlyReturnSessionLike {
  readonly messages: readonly EarlyReturnMessageLike[];
}

export interface EarlyReturnMessageLike {
  role: string;
  /** assistant / toolResult の本文。 */
  content?: unknown;
  /** toolResult のツール名。 */
  toolName?: string;
  /** toolResult のエラーフラグ。 */
  isError?: boolean;
}

/** 判定に必要な最小のレコード像。`AgentRecord` の部分型。 */
export interface EarlyReturnRecordLike {
  /** レコード単位の自動 Steer 再送回数（0 始まり）。既定 0。 */
  earlyReturnSteers?: number;
  /** 上限到達の「早帰り検知（上限到達）」注記を 1 度載せたか（重複防止）。 */
  earlyReturnExhaustedNoted?: boolean;
  /** 空ターンバケツの通算回数（System 1 の earlyReturnSteers とは独立）。既定 0。 */
  emptyTurnSteers?: number;
  /** 空ターンバケツの連続回数。空ターンでないターンが確定すると 0 に戻る。既定 0。 */
  emptyTurnStreak?: number;
  /** 空ターンバケツの上限到達注記を 1 度載せたか（重複防止）。 */
  emptyTurnExhaustedNoted?: boolean;
}

/**
 * 空ターン（本文空＋toolCall無し）バケツの連続上限。
 *
 * 上流の空応答が連続するのは「同じ原因で毎回空になる」状態なので、ここで打ち切って
 * 親に判断を委ねる。System 1 の INCOMPLETE（作業を投げ出した）とは質が違うため、
 * 6 回カウンタを消費させず独立したバケツで数える。
 */
export const EMPTY_TURN_CONSECUTIVE_CAP = 6;

/**
 * 空ターンバケツの通算上限。
 *
 * 連続が途切れている（間に本文ありのターンが挟まった）場合は、その都度 6 回分の
 * 連続枠を回復させると総量が青天井になる。そこで通算 24 回を絶対上限とする。
 */
export const EMPTY_TURN_TOTAL_CAP = 24;

/** `bumpEmptyTurnSteers` の結果。 */
export interface EmptyTurnBudget {
  /** このパスで自動 Steer を撃てるか。false = 上限到達（親通知へフォールスルー）。 */
  allowed: boolean;
  /** バケツ内の通算回数（進めた後の値）。 */
  count: number;
  /** バケツ内の連続回数（進めた後の値）。 */
  streak: number;
  /** 適用される上限（表示用）。連続枠が生きていれば 6、途切れていれば 24。 */
  cap: number;
}

// ---------------------------------------------------------------------------
// System 1 クライアント
// ---------------------------------------------------------------------------

/** System 1 へ投げる質問の選択肢と判定基準（プロトコル固定・機械可読）。 */
const SYSTEM_ONE_QUESTION_ID = "action";
const SYSTEM_ONE_CHOICES = ["DONE", "QUESTION", "INCOMPLETE"] as const;

const SYSTEM_ONE_INSTRUCTIONS =
  "このメッセージは、エージェントが実行途中の宣言か？それともエージェントからの質問・確認か？それともタスクの完成報告か？を判定してください";

export const SYSTEM_ONE_CRITERIA: Record<(typeof SYSTEM_ONE_CHOICES)[number], string> = {
  DONE:
    "タスクが完全に完了し、実装・修正・テストなど指示された作業がすべて終わった完成報告を行っている。※コードレビューや調査タスクにおける指摘一覧も完成報告とする。ただし作業途中の宣言（『〜します』『〜確認します』『〜書き直します』等）が含まれる場合は DONE ではない。" +
    "※次のいずれかに当てはまる場合は DONE とする：" +
    "(a) 親からの中断・停止・打ち切り指示に従って作業を止め、何がどこまで終わったかを報告している（未完了の工程が残っていても、止めたのは指示の結果なので未完遂ではない）、" +
    "(b) ブロッカー・前提条件・判断待ちを明示的に申告し、残作業の引き継ぎ先（親・別エージェント・ビルド担当など）を宣言している、" +
    "(c) 作業の結果として『これ以上は進められない』『この方針では達成できない』と根拠つきで結論づけている。",
  QUESTION:
    "親に質問・確認を求めている、またはどう進めるか指示を仰いでいる。",
  INCOMPLETE:
    "タスクが実行途中、『〜します』『〜を確認します』『〜書き直します』などの作業途中の宣言だけで実際の作業を完了せずに終了している、または未解決のエラーを放置している。" +
    "※中断指示への従順な停止、明示的なブロッカー申告、引き継ぎ宣言は INCOMPLETE にしない（それぞれ DONE の (a)(b)(c) を参照）。",
};

/**
 * 確信度スコアの下限。System 1 が確率分布で返す勝者の確率がこれ未満なら接戦・低確信度
 * とみなし、無理に早帰り判定せず安全側（pass）に倒す。これにより
 * `{INCOMPLETE: 0.34, DONE: 0.33, QUESTION: 0.33}` のような僅差での自動 Steer の
 * 無駄撃ちを防ぐ（fail-open 最優先）。明示的な `choice` が返った場合は確信度 1.0 扱い。
 */
export const SYSTEM_ONE_CONFIDENCE_THRESHOLD = 0.5;

/** System 1 の `/v1/systemone` レスポンスのうち、判定に使う部分の最小形状。 */
export interface SystemOneAnswer {
  choice?: unknown;
  probabilities?: Record<string, unknown>;
}

export interface SystemOneResponse {
  answers?: Record<string, SystemOneAnswer>;
}

/** 判定に使う子エージェントの状態スナップショット（System 1 の `state` に入る）。 */
export interface SystemOneStateInput {
  /** 子に渡された元タスク指示。 */
  instruction?: string;
  /** 子のセッション（直近ツール結果と最終発話を抽出する）。 */
  session?: EarlyReturnSessionLike;
  /** 未完了 ToDo の本文一覧。 */
  todos?: readonly { content: string }[];
  /** エージェント種別（executor / explore / plan など役割情報）。 */
  agentType?: string;
  /** UI 概要（description）。instruction が無いときのフォールバックにも使う。 */
  taskDescription?: string;
  /**
   * 現ターンの開始位置（= prompt 送信直前の messages.length）。最終 assistant の
   * 探索はここ以降に限定する — resume が新たな assistant をコミットせず completed に
   * なった場合でも、前ターンの古い空 assistant を拾って誤 early-return しない
   * （{@link getLastAssistantText} の startIndex 契約と一貫）。未指定 / 0 は
   * 全履歴が現ターンに属する（= 新規 spawn）として扱う。
   */
  startIndex?: number;
}

/** messages の content（string / 配列 / 不在）を文字列に落とす。 */
function textOf(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return (content as any[])
    .filter((c) => c?.type === "text")
    .map((c) => typeof c?.text === "string" ? c.text : "")
    .join("\n");
}

function resultText(msg: EarlyReturnMessageLike): string {
  return typeof msg.content === "string" ? msg.content : textOf(msg.content);
}

/**
 * 現ターン（`startIndex` 以降）の最後の assistant メッセージを探して本文を返す。
 * `startIndex`（既定 0 = 全履歴）より前は見ない。これがないと resume が assistant を
 * コミットせず終わったときに前ターンの本文を拾ってしまう（#144 と同型の境界問題）。
 */
function lastAssistantText(messages: readonly EarlyReturnMessageLike[], startIndex = 0): string {
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    return textOf(msg.content).trim();
  }
  return "";
}

/**
 * assistant メッセージが toolCall を含むか（＝作業継続中の正常なターン終了）。
 *
 * `content` 配列内の `type: "toolCall"` ブロックと、トップレベル `toolCalls`
 * プロパティ（pi-ai の AssistantMessage 形状）の両方を見る。EarlyReturnMessageLike
 * はこの部分型を受け付けるため、どちらの形状でも検知できる。
 */
function hasToolCall(msg: EarlyReturnMessageLike): boolean {
  if (Array.isArray(msg.content)) {
    if ((msg.content as any[]).some((c) => c?.type === "toolCall")) return true;
  }
  const calls = (msg as { toolCalls?: unknown }).toolCalls;
  if (Array.isArray(calls) && calls.length > 0) return true;
  return false;
}

/**
 * 直近の assistant メッセージが「本文なし・toolCall なし」で終わったか。
 *
 * ツール実行後に本文を一切出さずにターンが終了したケース。System 1 に渡す状態には
 * この事実が現れにくく（最終メッセージ節が丸ごと省略される）、System 1 が DONE と
 * 誤判定して親へ完了通知が通ってしまう。そこで決定論的に拾う。toolCall を含む
 * assistant は「作業継続中」なので対象外（正常なターン終了を誤検知しない）。
 */
function isEmptyFinalTurn(messages: readonly EarlyReturnMessageLike[], startIndex = 0): boolean {
  for (let i = messages.length - 1; i >= startIndex; i--) {
    const msg = messages[i];
    if (msg.role !== "assistant") continue;
    return textOf(msg.content).trim() === "" && !hasToolCall(msg);
  }
  return false;
}

/**
 * 直近 N 件のツール結果の要約（エラー判定は System 1 に委ねるので加工しない）。
 *
 * `startIndex`（既定 0 = 全履歴）より前は見ない。`lastAssistantText` /
 * `isEmptyFinalTurn` と同じ境界を共有させることで、resume 直後に前ターンの
 * エラー toolResult が System 1 の判断材料へ残り、誤って INCOMPLETE 側へ
 * 倒れる事故を防ぐ。
 */
function recentToolResults(
  messages: readonly EarlyReturnMessageLike[],
  limit = 5,
  startIndex = 0,
): string[] {
  const out: string[] = [];
  for (let i = messages.length - 1; i >= startIndex && out.length < limit; i--) {
    const msg = messages[i];
    if (msg.role !== "toolResult") continue;
    const head = resultText(msg).slice(0, 400);
    out.push(`[${msg.toolName ?? "tool"}${msg.isError ? " (error)" : ""}] ${head}`);
  }
  return out.reverse();
}

/** System 1 へ送る `state` 文字列を組み立てる。 */
export function buildSystemOneState(input: SystemOneStateInput): string {
  const parts: string[] = [];
  parts.push(`## エージェント種別: ${input.agentType ?? "subagent"}`);
  const instruction = input.instruction?.trim() || input.taskDescription?.trim();
  if (instruction) parts.push(`## 指示: ${instruction}`);
  const messages = input.session?.messages ?? [];
  const startIndex = input.startIndex ?? 0;
  const tools = recentToolResults(messages, 5, startIndex);
  if (tools.length > 0) parts.push(`## 直近のツール実行結果\n${tools.join("\n")}`);
  const final = lastAssistantText(messages, startIndex);
  if (final) parts.push(`## 最終メッセージ: ${final}\n\n注: これがコードレビュー・調査・監査タスクの成果物であれば、問題点・不具合の指摘一覧もタスクの完成である。ただし作業途中の宣言（『〜します』『〜確認します』『〜書き直します』等）は完成報告ではない。`);
  else if (isEmptyFinalTurn(messages, startIndex)) parts.push("## 最終メッセージ: (空 — 本文を一切出さずにターンが終了しました)");
  if (input.todos && input.todos.length > 0) {
    parts.push(`## 未完了 ToDo\n${input.todos.map((t) => `- ${t.content}`).join("\n")}`);
  }
  return parts.join("\n\n");
}

/**
 * System 1 判定の最低限の可用性チェック。endpoint / model が揃っていなければ
 * 「設定されていない」扱いで fail-open する（API キーは任意）。
 */
function resolveConfig(override?: SystemOneConfig): { config: SystemOneConfig; endpoint: string; model: string; timeoutMs: number } | undefined {
  const config = override ?? getSystemOneConfig();
  if (!config?.endpoint || !config?.model) return undefined;
  return {
    config,
    endpoint: config.endpoint,
    model: config.model,
    timeoutMs: config.timeoutMs ?? DEFAULT_SYSTEM_ONE_TIMEOUT_MS,
  };
}

/**
 * System 1 分類器に問い合わせ、応答の choice 文字列（任意語彙）とその確信度を返す。
 *
 * choice が取れない場合（未設定・通信エラー・タイムアウト・解釈不能）は
 * `undefined` を返し、呼び出し側が fail-open（pass）する。この関数は**絶対に
 * throw しない**。choice の語彙は判定しない — それを verdict に写像するのは
 * {@link mapChoiceToVerdict} の役割。明示的な `choice` が返った場合は確信度 1.0、
 * probabilities 由来の場合は勝者の確率が確信度になる（{@link SYSTEM_ONE_CONFIDENCE_THRESHOLD}
 * 未満なら呼び出し側が fail-open する）。
 *
 * `fetchImpl` はテスト注入用。既定はグローバル fetch。
 */
export async function askSystemOne(
  input: SystemOneStateInput,
  options: { config?: SystemOneConfig; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<{ choice: string; confidence: number } | undefined> {
  const resolved = resolveConfig(options.config);
  if (!resolved) return undefined;
  const { endpoint, model, timeoutMs } = resolved;
  const doFetch = options.fetchImpl ?? fetch;

  // タイムアウトは AbortController で厳密に張る。fetch が対応しない環境でも
  // Promise.race のタイマーが最後の砦になる（どちらか早い方が勝つ）。
  // timer は request / timeout を組み立てた直後に設定する（try 内）。
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let timedOut = false;
  const onOuterAbort = () => controller.abort();
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });

  try {
    // body の組み立て（buildSystemOneState が session.messages の形状を前提に走る）も
    // try 内に置く。異常なメッセージ配列で throw しても、ここで fail-open（undefined）に
    // 倒して throw を外に出さない — この関数は**絶対に throw しない**契約を守るため。
    const body = {
      model,
      state: buildSystemOneState(input),
      questions: {
        [SYSTEM_ONE_QUESTION_ID]: {
          type: "choice",
          instructions: SYSTEM_ONE_INSTRUCTIONS,
          criteria: SYSTEM_ONE_CRITERIA,
        },
      },
    };
    const headers: Record<string, string> = {
      "content-type": "application/json",
    };
    if (resolved.config.apiKey) headers.authorization = `Bearer ${resolved.config.apiKey}`;

    // fetch が signal を無視して解決する実装（・低速な keep-alive）でも確実に
    // タイムアウトで勝つよう、timer との race を張る。fetch が signal を尊重して
    // abort すればそちらが先に throw する（race の遅い方の timer は unhandled に
    // ならないよう resolve させて捨てる）。
    const request = doFetch(endpoint, {
      method: "POST",
      headers,
      body: JSON.stringify(body),
      signal: controller.signal,
    }).then(async (res) => {
      if (!res.ok) return undefined;
      const json = await res.json() as SystemOneResponse;
      return extractAnswer(json);
    });
    const timeout = new Promise<undefined>((resolve) => {
      timer = setTimeout(() => {
        timedOut = true;
        controller.abort();
        resolve(undefined);
      }, timeoutMs);
    });
    return await Promise.race([request, timeout]);
  } catch {
    // ネットワークエラー・JSON パース失敗・外部 signal 中断 → fail-open。
    return undefined;
  } finally {
    if (timer != null) clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
    void timedOut;
  }
}

/**
 * `/v1/systemone` レスポンスから生の choice 文字列（任意語彙）を抽出する。
 *
 * Jev / Laya プロトコルの応答形状は `answers.action.choice`（確定値）か
 * `answers.action.probabilities`（確率分布）のどちらか。プロキシはトップレベルにも
 * 同じ判定を載せる（encodeUnifiedVerdict）ため、answers.action が欠けていても
 * トップレベルから復元する。choice は語彙を検証せず**そのまま返す** — 語彙を verdict へ
 * 写像するのは {@link mapChoiceToVerdict} の役割。どちらも解釈できなければ
 * undefined（fail-open）。
 */
export function extractChoice(json: SystemOneResponse | undefined | null): string | undefined {
  return extractAnswer(json)?.choice;
}

/**
 * 確率分布から最大の選択肢とその確率（確信度）を返す。
 * 全ゼロ / NaN なら undefined = fail-open。
 */
function argmaxWithConfidence(probabilities: Record<string, unknown>): { choice: string; confidence: number } | undefined {
  let best: string | undefined;
  let bestScore = -1;
  for (const [choice, raw] of Object.entries(probabilities)) {
    const score = typeof raw === "number" ? raw : Number(raw);
    if (!Number.isFinite(score)) continue;
    if (score > bestScore) {
      bestScore = score;
      best = choice;
    }
  }
  // 全ての確率が 0 / NaN なら意味のある判定とは言えない → fail-open。
  if (!best || bestScore <= 0) return undefined;
  return { choice: best, confidence: bestScore };
}

/**
 * `/v1/systemone` レスポンスから生の choice と確信度を抽出する内部ヘルパ。
 *
 * `probabilities` が存在する場合は**そちらを優先**し、勝者の確率を確信度とする。
 * Jev / Laya 系クライアント（例: dennou-systemone）は `choice` と `probabilities`
 * を**両方**返すことがある。choice を無条件に確信度 1.0 にすると、
 * `{INCOMPLETE: 0.34, DONE: 0.33, QUESTION: 0.33}` のような接戦でも確信度 1.0 と
 * 誤認し {@link SYSTEM_ONE_CONFIDENCE_THRESHOLD} のガードをすり抜けてしまう。
 * probabilities がある限り、明示 choice の有無に関わらず確率分布が確信度の真実の源。
 *
 * probabilities が無い（＝確定値しか返さない旧クライアント）場合のみ choice → 1.0。
 * どちらも解釈できなければ undefined（fail-open）。
 */
function extractAnswer(json: SystemOneResponse | undefined | null): { choice: string; confidence: number } | undefined {
  const answer = json?.answers?.[SYSTEM_ONE_QUESTION_ID];
  const root = json as Record<string, unknown> | undefined | null;

  if (answer?.probabilities && typeof answer.probabilities === "object") {
    const best = argmaxWithConfidence(answer.probabilities as Record<string, unknown>);
    if (best) return best;
  }
  if (typeof answer?.choice === "string" && answer.choice.trim()) return { choice: answer.choice.trim(), confidence: 1 };

  // 旧形式クライアント向けに、トップレベルにも同じ判定が載っている。
  if (root?.probabilities && typeof root.probabilities === "object") {
    const best = argmaxWithConfidence(root.probabilities as Record<string, unknown>);
    if (best) return best;
  }
  if (typeof root?.choice === "string" && root.choice.trim()) return { choice: root.choice.trim(), confidence: 1 };

  return undefined;
}

/**
 * 応答の choice 文字列をゲートの 3 分岐へ写像する。
 *
 * 早帰り判定が扱う選択肢は本来の意味である DONE / QUESTION / INCOMPLETE（およびその
 * 日本語表記 完了 / 質問 / 未完遂）のみ。それ以外の語彙（例：コンテキスト triage 用の
 * 維持 / 要約 / 落とす）は本来の意味と無関係なので**写像しない** — 未知の選択肢を
 * `undefined`（fail-open = pass）とする。無関係な語彙を早帰りに結びつけるのは誤判定の
 * 温床になる。大文字小文字は吸収する。
 */
function mapChoiceToVerdict(choice: string): EarlyReturnVerdict | undefined {
  switch (choice.trim().toLowerCase()) {
    case "done":
    case "完了":
      return "pass";
    case "question":
    case "質問":
      return "question";
    case "incomplete":
    case "未完遂":
      return "early-return";
    default:
      return undefined;
  }
}

// ---------------------------------------------------------------------------
// ゲート（判定の入り口）
// ---------------------------------------------------------------------------

/**
 * 【早帰り判定】これは終わったか？質問・確認か？それとも未完遂の早帰りか？
 *
 * 3分岐:
 *   - pass         → 親へ通常通知（完了）。
 *   - question     → 未完遂ではない。自動 Steer をスキップし、親へ通知して回答を待つ。
 *   - early-return → 未完遂の早帰り。親通知を保留し、自動 Steer で継続させる。
 *
 * 判定は**すべて System 1 分類器に一本化**（正規表現ルールは全廃）。System 1 が
 * 判定を返せない場合は fail-open で pass（親へ通知）。ask_user 待機中は System 1 に
 * 問わず question（親の回答待ちだから System 1 に判定させる意味がない）。
 *
 * @param askPending  ask_user 待機中か（index.ts の `isAskUserWaiting` で解決）。
 */
export async function judgeEarlyReturn(
  input: SystemOneStateInput,
  askPending = false,
  options: { config?: SystemOneConfig; fetchImpl?: typeof fetch; signal?: AbortSignal } = {},
): Promise<EarlyReturnJudgement> {
  if (askPending) {
    return {
      verdict: "question",
      reason: "ask-user-pending",
      detail: "ask_user で親に質問中 — 親の回答を待っています。",
    };
  }

  // 決定論的プリチェック: 直近 assistant が本文なし・toolCall なしで終わっているなら
  // System 1 に問わず early-return。ツール実行後に本文を一切出さずにターンを終えた
  // ケースは、buildSystemOneState の最終メッセージ節が丸ごと省略されてしまい System 1 が
  // 「空で終わった」事実を掴めず DONE と誤判定していた（実測のすり抜け）。決定論に倒す。
  if (isEmptyFinalTurn(input.session?.messages ?? [], input.startIndex ?? 0)) {
    return {
      verdict: "early-return",
      reason: "empty-final-turn",
      detail: "本文を一切出さずにターンが終了しました（空メッセージ）。",
    };
  }

  const answer = await askSystemOne(input, options);
  if (answer === undefined) {
    const configured = resolveConfig(options.config) !== undefined;
    return {
      verdict: "pass",
      reason: "system-one-unavailable",
      detail: configured
        ? "システムワンが判定を返せなかったため完了として親へ通知します（fail-open）。"
        : "システムワンが設定されていないため完了として親へ通知します（fail-open）。",
    };
  }
  const { choice, confidence } = answer;
  const verdict = mapChoiceToVerdict(choice);
  if (verdict === undefined) {
    // 未知の語彙が返ってきた。早帰りに結びつけず fail-open する。
    return {
      verdict: "pass",
      reason: "system-one-unavailable",
      detail: `システムワンが未知の選択肢「${choice}」を返したため完了として親へ通知します（fail-open）。`,
    };
  }
  if (confidence < SYSTEM_ONE_CONFIDENCE_THRESHOLD) {
    // 低確信度・接戦。無理に判断せず安全側（pass）に倒す — 誤 early-return で
    // 自動 Steer を無駄撃ちするより、親へ通常通知する方がコストが低い。
    return {
      verdict: "pass",
      reason: "system-one-low-confidence",
      detail: `システムワン判定「${choice}」の確信度が低いため（${confidence.toFixed(2)} < ${SYSTEM_ONE_CONFIDENCE_THRESHOLD}）完了として親へ通知します（fail-open）。`,
    };
  }
  return {
    verdict,
    reason: "system-one",
    detail: `システムワン判定: ${choice}（確信度 ${confidence.toFixed(2)}）。`,
  };
}

/** 自動 Steer の再送回数を 1 進める（破壊的）。 */
export function bumpEarlyReturnSteers(record: EarlyReturnRecordLike): number {
  record.earlyReturnSteers = (record.earlyReturnSteers ?? 0) + 1;
  return record.earlyReturnSteers;
}

/**
 * 空ターンバケツの回数を 1 進め、上限判定まで済ませる（破壊的）。
 *
 * 上限は 2 段構え:
 *   - 連続 {@link EMPTY_TURN_CONSECUTIVE_CAP} 回を超えたら打ち切り（同じ原因で空が続く）。
 *   - 通算 {@link EMPTY_TURN_TOTAL_CAP} 回を超えたら打ち切り（連続が途切れても青天井にしない）。
 * 空ターンでないターンが確定したら、呼び出し側が {@link resetEmptyTurnStreak} で連続を切る。
 */
export function bumpEmptyTurnSteers(record: EarlyReturnRecordLike): EmptyTurnBudget {
  record.emptyTurnSteers = (record.emptyTurnSteers ?? 0) + 1;
  record.emptyTurnStreak = (record.emptyTurnStreak ?? 0) + 1;
  const count = record.emptyTurnSteers;
  const streak = record.emptyTurnStreak;
  const consecutiveExhausted = streak > EMPTY_TURN_CONSECUTIVE_CAP;
  const totalExhausted = count > EMPTY_TURN_TOTAL_CAP;
  return {
    allowed: !consecutiveExhausted && !totalExhausted,
    count,
    streak,
    cap: consecutiveExhausted || totalExhausted
      ? EMPTY_TURN_TOTAL_CAP
      : EMPTY_TURN_CONSECUTIVE_CAP,
  };
}

/**
 * 空ターンの「連続」を切る。空ターンでないターンが確定した時に呼ぶ。
 * 通算カウンタ（`emptyTurnSteers`）は保持する — 24 回の絶対上限を効かせるため。
 */
export function resetEmptyTurnStreak(record: EarlyReturnRecordLike): void {
  record.emptyTurnStreak = 0;
}

/** 空ターンバケツが上限に達した時に親通知へ載せる前置き。 */
export function buildEmptyTurnExhaustedNote(count: number, streak: number, detail: string): string {
  return `【早帰り検知（上限到達）】本文を出さない空ターンが続いたため自動で続行させましたが（通算 ${count} 回・連続 ${streak} 回）、上限に達したため以降の再送は停止します — 親で判断してください。\n${detail}`;
}

/**
 * 親起点の resume / 新しいタスク起動時に、早帰りゲートの状態をリセットする。
 *
 * 新しいタスクは新しいチャンスなので、過去に自動 Steer を使い切った子でも再びゲート対象に
 * 戻す。これがないと一度上限に達した子が永久にゲート対象外になり、次のタスクで早帰りしても
 * 突っ返せなくなる。自動 Steer 自身が発火させる resume はこの関数を通さない（カウンタ維持）。
 */
export function resetEarlyReturnGate(record: EarlyReturnRecordLike): void {
  record.earlyReturnSteers = 0;
  record.earlyReturnExhaustedNoted = false;
  record.emptyTurnSteers = 0;
  record.emptyTurnStreak = 0;
  record.emptyTurnExhaustedNoted = false;
}
