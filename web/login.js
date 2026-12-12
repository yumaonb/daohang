(() => {
  "use strict";

  const form = document.getElementById("login-form");
  const passwordInput = document.getElementById("password");
  const passwordToggle = document.getElementById("password-toggle-button");
  const button = document.getElementById("login-button");
  const status = document.getElementById("status");
  const encoder = new TextEncoder();
  const proofBatchSize = 1024;
  const maxDifficulty = 32;
  let pendingChallenge = null;
  let busy = false;
  try {
    if (window.sessionStorage?.getItem("navigation-auth-redirect-notice") === "1") {
      window.sessionStorage.removeItem("navigation-auth-redirect-notice");
      window.AppToast?.show("检测到未登录，已跳转至登录页面。", "info");
    }
  } catch {
    // Ignore storage access failures on the login page.
  }
  if (passwordToggle) {
    passwordToggle.addEventListener("pointerdown", (event) => {
      if (event.isPrimary) event.preventDefault();
    });
    passwordToggle.addEventListener("click", () => {
      const visible = passwordInput.type === "password";
      passwordInput.type = visible ? "text" : "password";
      const label = visible ? "隐藏密码" : "显示密码";
      passwordToggle.setAttribute("aria-label", label);
      passwordToggle.setAttribute("title", label);
      passwordToggle.setAttribute("aria-pressed", visible ? "true" : "false");
    });
  }

  function showError(message) {
    const text = String(message || "登录失败，请检查密码后重试。");
    window.AppToast.show(text, "error");
    status.textContent = "";
    status.className = "status";
  }

  function parseChallenge(value) {
    if (!value || typeof value !== "object") {
      return null;
    }
    const token = value.token;
    const difficulty = value.difficulty;
    if (
      typeof token !== "string" ||
      token.length === 0 ||
      !Number.isInteger(difficulty) ||
      difficulty < 0 ||
      difficulty > 256
    ) {
      return null;
    }
    return { token, difficulty };
  }

  function leadingZeroBits(digest) {
    const bytes = new Uint8Array(digest);
    let count = 0;
    for (const byte of bytes) {
      if (byte === 0) {
        count += 8;
        continue;
      }
      return count + Math.clz32(byte) - 24;
    }
    return count;
  }

  function yieldToMainThread() {
    return new Promise((resolve) => setTimeout(resolve, 0));
  }

  async function solveChallenge(challenge) {
    const subtle = globalThis.crypto && globalThis.crypto.subtle;
    if (!subtle || typeof subtle.digest !== "function") {
      throw new Error("当前页面无法完成安全验证，请使用 HTTPS 访问后重试。");
    }
    if (challenge.difficulty > maxDifficulty) {
      throw new Error("安全验证参数异常，请刷新页面后重试。");
    }

    let nonce = 0n;
    while (true) {
      const values = [];
      const proofs = [];
      for (let index = 0; index < proofBatchSize; index += 1) {
        const value = (nonce + BigInt(index)).toString();
        values.push(value);
        proofs.push(
          subtle.digest(
            "SHA-256",
            encoder.encode(`${challenge.token}:${value}`)
          )
        );
      }
      nonce += BigInt(proofBatchSize);

      const digests = await Promise.all(proofs);
      for (let index = 0; index < digests.length; index += 1) {
        if (leadingZeroBits(digests[index]) >= challenge.difficulty) {
          return `${challenge.token}:${values[index]}`;
        }
      }

      // Web Crypto is asynchronous, but yielding also prevents large batches
      // from starving input and rendering work on slower mobile devices.
      await yieldToMainThread();
    }
  }

  async function postLogin(password, proof) {
    const body = { password };
    if (proof) {
      body.challenge = proof.challenge;
      body.proof = proof.proof;
    }

    const response = await window.NavAPI.fetch("/api/login", {
      method: "POST",
      credentials: "same-origin",
      cache: "no-store",
      headers: {
        "Content-Type": "application/json",
        Accept: "application/json"
      },
      body: JSON.stringify(body)
    });

    if (response.ok) {
      return { ok: true };
    }

    let message = "登录失败，请检查密码后重试。";
    let challenge = null;
    try {
      const data = await response.json();
      if (data && typeof data.error === "string" && data.error) {
        message = data.error;
      }
      challenge = parseChallenge(data && data.challenge);
    } catch {
      // 非 JSON 响应沿用默认提示。
    }
    return { ok: false, message, challenge, status: response.status };
  }

  form.addEventListener("submit", async (event) => {
    event.preventDefault();
    if (busy) {
      return;
    }
    busy = true;
    status.className = "status";
    status.textContent = "";
    const stopBusy = window.AppToast && typeof window.AppToast.busy === "function"
      ? window.AppToast.busy(button, "验证中")
      : (() => {
          button.disabled = true;
          return undefined;
        })();
    const password = passwordInput.value;

    try {
      const challenge = pendingChallenge;
      pendingChallenge = null;
      let proof = null;

      if (challenge) {
        await yieldToMainThread();
        proof = {
          challenge: challenge.token,
          proof: await solveChallenge(challenge)
        };
      }

      const result = await postLogin(password, proof);
      if (result.ok) {
        pendingChallenge = null;
        window.location.replace("/");
        return;
      }

      if (result.status === 400 && result.message === "访问密码未启用") {
        window.location.replace("/");
        return;
      }

      if (result.challenge) {
        pendingChallenge = result.challenge;
      }
      throw new Error(result.message);
    } catch (error) {
      showError(error.message);
      // 保持焦点在输入框上，浏览器自带的显示/隐藏密码按钮不会消失。
      passwordInput.focus();
    } finally {
      busy = false;
      if (stopBusy) {
        stopBusy();
      } else {
        button.disabled = false;
      }
    }
  });

})();
