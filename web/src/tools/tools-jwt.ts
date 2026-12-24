// JWT 解析与验签 UI。
//
// 只做解码和验证，不提供签发：签发需要把私钥贴进网页，
// 这不是一个应该鼓励的习惯。所有处理都在本地完成，不发任何请求。
//
// 验签是异步的（crypto.subtle），输入一变就重算；用代际计数丢弃过期结果，
// 卸载后晚到的结果也不再写 DOM。

import "../styles/tools/jwt.css";
import { h } from "../lib/dom";
import type { ToolFactory } from "./types";
import { actions, checkbox, copyButton, errorLine, field, select, showError, textarea } from "./shared";
import {
  analyzeTimes,
  decodeJwt,
  expectedKeyKind,
  isAlgNone,
  normalizeToken,
  subtleUnavailableReason,
  verifyJws,
  type Decoded,
  type DecodedJws,
  type KeyInput,
  type KeyKind,
  type TimeReport,
  type TokenTimeStatus,
  type VerifyResult,
} from "./jwt-core";

const STATUS_BADGE: Record<TokenTimeStatus, readonly [string, string]> = {
  valid: ["有效", "badge badge--success"],
  expired: ["已过期", "badge badge--danger"],
  "not-yet": ["尚未生效", "badge badge--warning"],
  unknown: ["时间声明异常", "badge badge--warning"],
};

const CLAIM_LABEL = { exp: "过期时间", nbf: "生效时间", iat: "签发时间" } as const;

/** 相对时间随时钟变化，定时重画；30 秒的粒度对「X 分钟后过期」足够。 */
const TIME_REFRESH_MS = 30_000;

function formatLocal(seconds: number): string {
  // JWT 的时间是 Unix 秒，只在构造 Date 时 ×1000。
  const date = new Date(seconds * 1000);
  if (Number.isNaN(date.getTime())) return "超出可表示范围";
  return date.toLocaleString("zh-CN", { hour12: false });
}

function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export const factory: ToolFactory = (ctx) => {
  const tokenInput = textarea("粘贴 JWT（可带 Bearer 前缀）", { rows: 5 });
  const error = errorLine();

  const raw = h("pre", { class: "jwt-raw", attrs: { "aria-label": "按段着色的 token" } });
  const rawField = field("Token", raw, "红色 header · 蓝色 payload · 绿色 signature");
  const badges = h("div", { class: "jwt-badges" });
  const notices = h("div", { class: "tool-body" });

  const headerOut = h("pre", { class: "jwt-json jwt-json--header" });
  const payloadOut = h("pre", { class: "jwt-json jwt-json--payload" });
  const jsonGrid = h(
    "div",
    { class: "tool-grid-2" },
    h(
      "div",
      { class: "tool-field" },
      h("span", { class: "tool-field-label" }, "Header"),
      headerOut,
      actions(copyButton(() => headerOut.textContent ?? "", ctx.toast, "复制 Header")),
    ),
    h(
      "div",
      { class: "tool-field" },
      h("span", { class: "tool-field-label" }, "Payload"),
      payloadOut,
      actions(copyButton(() => payloadOut.textContent ?? "", ctx.toast, "复制 Payload")),
    ),
  );

  const timeList = h("ul", { class: "jwt-times" });
  const timeField = field("时间声明", timeList);

  // ---- 验签区 ----
  const keyKind = select([
    ["secret", "HMAC 密钥（HS256/384/512）"],
    ["public", "公钥 PEM / JWK（RS / PS / ES / EdDSA）"],
  ]);
  const secretInput = textarea("HMAC 共享密钥", { rows: 2 });
  const base64Check = checkbox("密钥是 Base64 编码");
  const base64Box = base64Check.querySelector("input") as HTMLInputElement;
  const publicInput = textarea("-----BEGIN PUBLIC KEY-----\n…\n-----END PUBLIC KEY-----\n或 JWK JSON", { rows: 6 });
  const secretField = field("密钥", secretInput);
  const publicField = field("公钥", publicInput, "只需公钥；不要把私钥粘贴到任何网页里。");
  const kindHint = h("p", { class: "jwt-notice jwt-notice--warning" });
  kindHint.hidden = true;
  const result = h("p", { class: "jwt-result jwt-result--pending", attrs: { role: "status", "aria-live": "polite" } });

  const unavailable = subtleUnavailableReason();
  const verifySection = h(
    "section",
    { class: "jwt-verify" },
    h("h3", { class: "jwt-verify-title" }, "验证签名"),
    unavailable
      ? h("p", { class: "jwt-notice jwt-notice--warning" }, unavailable)
      : [field("密钥类型", keyKind), kindHint, secretField, base64Check, publicField, result],
  );

  let decoded: Decoded | null = null;
  // 用户手动选过密钥类型后就不再按 alg 自动切换，免得覆盖他的选择。
  let kindTouched = false;
  let verifyGeneration = 0;
  let disposed = false;

  const setResult = (status: VerifyResult["status"] | "pending", message: string): void => {
    result.className = `jwt-result jwt-result--${status}`;
    result.textContent = message;
  };

  const syncKeyFields = (): void => {
    const isSecret = keyKind.value === "secret";
    secretField.hidden = !isSecret;
    base64Check.hidden = !isSecret;
    publicField.hidden = isSecret;

    // 防算法混淆：所选密钥类型与 header 的 alg 不符时显式提示。
    const expected = decoded?.kind === "jws" ? expectedKeyKind(decoded.alg) : null;
    if (decoded?.kind === "jws" && expected && expected !== keyKind.value) {
      kindHint.textContent = `token 的 alg 是 ${decoded.alg}，应使用${
        expected === "secret" ? " HMAC 密钥" : "公钥"
      }。用错密钥类型验签是算法混淆攻击的常见入口。`;
      kindHint.hidden = false;
    } else {
      kindHint.hidden = true;
    }
  };

  const currentKey = (): KeyInput =>
    keyKind.value === "secret"
      ? { kind: "secret", secret: secretInput.value, base64: base64Box.checked }
      : { kind: "public", text: publicInput.value };

  const runVerify = async (): Promise<void> => {
    if (unavailable) return;
    verifyGeneration += 1;
    const generation = verifyGeneration;
    if (!decoded || decoded.kind !== "jws") {
      setResult("pending", decoded?.kind === "jwe" ? "JWE 无法验签。" : "先粘贴一个 token。");
      return;
    }
    const token: DecodedJws = decoded;
    if (isAlgNone(token.alg)) {
      // 不依赖密钥输入，直接拒绝。
      const r = await verifyJws(token, currentKey());
      if (disposed || generation !== verifyGeneration) return;
      setResult(r.status, r.message);
      return;
    }
    const key = currentKey();
    if ((key.kind === "secret" ? key.secret : key.text.trim()) === "") {
      setResult("pending", "填写密钥后自动验证。");
      return;
    }
    setResult("pending", "验证中…");
    const r = await verifyJws(token, key);
    if (disposed || generation !== verifyGeneration) return;
    setResult(r.status, r.message);
  };

  const renderTimes = (report: TimeReport): void => {
    timeList.replaceChildren();
    for (const c of report.claims) {
      timeList.append(
        h(
          "li",
          { class: "jwt-time" },
          h("span", { class: "jwt-time-name", title: CLAIM_LABEL[c.name] }, c.name),
          h("span", {}, CLAIM_LABEL[c.name]),
          h("span", { class: "jwt-time-local" }, c.seconds === null ? JSON.stringify(c.raw) : formatLocal(c.seconds)),
          h("span", { class: "jwt-time-rel" }, c.relative),
        ),
      );
    }
    timeField.hidden = report.claims.length === 0;
  };

  const renderBadges = (): void => {
    badges.replaceChildren();
    if (!decoded) return;
    if (decoded.kind === "jwe") {
      badges.append(h("span", { class: "badge badge--muted" }, "JWE（加密）"));
      return;
    }
    badges.append(h("span", { class: "badge badge--mono" }, `alg: ${decoded.alg || "（缺失）"}`));
    const typ = decoded.header["typ"];
    if (typeof typ === "string") badges.append(h("span", { class: "badge badge--mono" }, `typ: ${typ}`));
    const kid = decoded.header["kid"];
    if (typeof kid === "string") badges.append(h("span", { class: "badge badge--mono" }, `kid: ${kid}`));
    const report = analyzeTimes(decoded.payload, nowSeconds());
    if (report.claims.length > 0) {
      const [label, cls] = STATUS_BADGE[report.status];
      badges.append(h("span", { class: cls }, label));
    } else {
      badges.append(h("span", { class: "badge badge--muted" }, "无过期时间"));
    }
    renderTimes(report);
  };

  const renderRaw = (d: Decoded | null, text: string): void => {
    raw.replaceChildren();
    if (!d) {
      raw.textContent = text;
      return;
    }
    const classes =
      d.kind === "jws"
        ? ["jwt-seg--header", "jwt-seg--payload", "jwt-seg--signature"]
        : ["jwt-seg--header", "jwt-seg--jwe", "jwt-seg--jwe", "jwt-seg--jwe", "jwt-seg--jwe"];
    d.parts.forEach((part, i) => {
      if (i > 0) raw.append(h("span", { class: "jwt-dot" }, "."));
      raw.append(h("span", { class: classes[i] ?? "" }, part));
    });
  };

  const render = (): void => {
    const text = normalizeToken(tokenInput.value);
    notices.replaceChildren();
    decoded = null;

    if (text === "") {
      showError(error, "");
      rawField.hidden = true;
      jsonGrid.hidden = true;
      timeField.hidden = true;
      badges.replaceChildren();
      syncKeyFields();
      void runVerify();
      return;
    }

    try {
      decoded = decodeJwt(text);
      showError(error, "");
    } catch (e) {
      showError(error, e instanceof Error ? e.message : String(e));
    }

    rawField.hidden = false;
    renderRaw(decoded, text);
    renderBadges();

    if (decoded?.kind === "jwe") {
      notices.append(
        h(
          "p",
          { class: "jwt-notice jwt-notice--warning" },
          `这是 JWE（加密的 JWT，5 段）。内容经过加密${
            decoded.header && typeof decoded.header["enc"] === "string" ? `（${decoded.header["enc"]}）` : ""
          }，需要接收方私钥或共享密钥才能解密，本工具只显示明文 header。`,
        ),
      );
      headerOut.textContent = decoded.headerJson || "（header 无法解码）";
      payloadOut.textContent = "（已加密）";
      jsonGrid.hidden = false;
      timeField.hidden = true;
    } else if (decoded) {
      if (isAlgNone(decoded.alg)) {
        notices.append(
          h(
            "p",
            { class: "jwt-notice jwt-notice--danger", attrs: { role: "alert" } },
            decoded.alg === ""
              ? "⚠ header 缺少 alg：无法判断签名算法，不应信任此 token。"
              : "⚠ alg 为 none：这个 token 没有签名，任何人都能伪造。服务端必须拒绝它。",
          ),
        );
      }
      headerOut.textContent = decoded.headerJson;
      payloadOut.textContent = decoded.payloadJson;
      jsonGrid.hidden = false;

      // 按 alg 自动选密钥类型，减少一次手动切换。
      const expected = expectedKeyKind(decoded.alg);
      if (expected && !kindTouched) keyKind.value = expected satisfies KeyKind;
    } else {
      jsonGrid.hidden = true;
      timeField.hidden = true;
    }

    syncKeyFields();
    void runVerify();
  };

  tokenInput.addEventListener("input", render);
  keyKind.addEventListener("change", () => {
    kindTouched = true;
    syncKeyFields();
    void runVerify();
  });
  secretInput.addEventListener("input", () => void runVerify());
  base64Box.addEventListener("change", () => void runVerify());
  publicInput.addEventListener("input", () => void runVerify());

  const timer = window.setInterval(() => {
    if (decoded?.kind === "jws") renderBadges();
  }, TIME_REFRESH_MS);

  const element = h(
    "div",
    { class: "tool-body" },
    h("p", { class: "jwt-notice" }, "token 与密钥只在本地浏览器中处理，不会发送到任何服务器。本工具只解码与验证，不提供签发。"),
    field("JWT", tokenInput),
    error,
    rawField,
    badges,
    notices,
    jsonGrid,
    timeField,
    verifySection,
  );

  render();

  return {
    element,
    unmount: () => {
      disposed = true;
      verifyGeneration += 1;
      window.clearInterval(timer);
    },
  };
};

export default factory;
