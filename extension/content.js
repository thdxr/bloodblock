// Content script for x.com / twitter.com.
// Extracts tweet text + author handle, asks the Blood WASM engine in
// `background.js` for a decision, collapses matching tweets if enabled, and
// drains a rate-limited block queue (X web API first, DOM menu fallback).

(() => {
  if (window.__bloodblockLoaded) return;
  window.__bloodblockLoaded = true;

  // X's public web-client bearer token (used by x.com itself alongside the
  // user's session cookie and `ct0` CSRF token).
  const X_BEARER =
    "AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA";

  let seenArticles = new WeakSet();
  // tweet key -> collapse label (null: evaluated, nothing to collapse)
  const seenKeys = new Map();
  const queue = [];
  let current = null;
  let draining = false;
  let backoffMs = 0;

  function nowLabel() {
    const d = new Date();
    return d.toTimeString().slice(0, 5);
  }

  function getCookie(name) {
    const parts = document.cookie.split(";");
    for (const part of parts) {
      const idx = part.indexOf("=");
      if (idx === -1) continue;
      if (part.slice(0, idx).trim() === name) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
    return "";
  }

  function getSelfHandle() {
    const link = document.querySelector('a[data-testid="AppTabBar_Profile_Link"]');
    const href = link?.getAttribute("href") || "";
    const m = /^\/([A-Za-z0-9_]{1,30})\/?$/.exec(href);
    return m ? m[1] : "";
  }

  function extractTweet(article) {
    const userName = article.querySelector('div[data-testid="User-Name"]');
    if (!userName) return null;

    let handle = "";
    let tweetId = "";

    const statusLink = userName.querySelector('a[href*="/status/"]');
    if (statusLink) {
      const href = statusLink.getAttribute("href") || "";
      const m = /^\/([A-Za-z0-9_]{1,30})\/status\/(\d+)/.exec(href);
      if (m) {
        handle = m[1];
        tweetId = m[2];
      }
    }

    if (!handle) {
      const links = userName.querySelectorAll('a[href^="/"]');
      for (const a of links) {
        const href = a.getAttribute("href") || "";
        const m = /^\/([A-Za-z0-9_]{1,30})$/.exec(href);
        if (m) {
          handle = m[1];
          break;
        }
      }
    }
    if (!handle) return null;

    // Separate the author's own tweetText from any nested quoted tweet's text.
    const textNodes = article.querySelectorAll('div[data-testid="tweetText"]');
    let text = "";
    let quoteText = "";
    for (const node of textNodes) {
      // Quoted tweets live inside a nested `div[role="link"]` that contains its
      // own `User-Name` (or are simply a subsequent tweetText inside the card).
      let isQuoted = false;
      let cur = node.parentElement;
      while (cur && cur !== article) {
        if (cur.getAttribute("role") === "link" && cur.querySelector('div[data-testid="User-Name"]')) {
          isQuoted = true;
          break;
        }
        cur = cur.parentElement;
      }
      const val = node.innerText || node.textContent || "";
      if (isQuoted) {
        quoteText += (quoteText ? "\n" : "") + val;
      } else if (!text) {
        text = val;
      } else {
        quoteText += (quoteText ? "\n" : "") + val;
      }
    }

    if (!text && !quoteText) return null;
    return { handle, tweetId, text, quoteText };
  }

  function collapseTweet(article, handle, label) {
    if (article.dataset.bloodblockHidden === "1") return;
    article.dataset.bloodblockHidden = "1";

    const children = Array.from(article.children);
    for (const ch of children) ch.style.display = "none";

    const bar = document.createElement("div");
    bar.setAttribute("data-bloodblock-bar", "1");
    bar.style.cssText = [
      "display:flex",
      "align-items:center",
      "justify-content:space-between",
      "gap:12px",
      "padding:10px 16px",
      "font:12px/1.4 ui-monospace,SFMono-Regular,Menlo,monospace",
      "color:#a1a1aa",
      "background:rgba(220,38,38,0.06)",
      "border-left:2px solid #dc2626",
    ].join(";");

    const msg = document.createElement("span");
    msg.textContent = `bloodblock: ${label} @${handle}`;

    const btn = document.createElement("button");
    btn.type = "button";
    btn.textContent = "Show";
    btn.style.cssText = [
      "background:transparent",
      "border:1px solid #3f3f46",
      "color:#e4e4e7",
      "border-radius:6px",
      "padding:2px 8px",
      "font:inherit",
      "cursor:pointer",
    ].join(";");
    btn.addEventListener("click", (e) => {
      e.stopPropagation();
      e.preventDefault();
      bar.remove();
      for (const ch of children) ch.style.display = "";
    });

    bar.append(msg, btn);
    article.appendChild(bar);
  }

  function sleep(ms) {
    return new Promise((r) => setTimeout(r, ms));
  }

  async function waitFor(selector, timeoutMs = 2500) {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      const el = document.querySelector(selector);
      if (el) return el;
      await sleep(60);
    }
    return null;
  }

  async function blockViaApi(handle) {
    const ct0 = getCookie("ct0");
    if (!ct0) return { ok: false, reason: "no_ct0" };

    const origin = location.origin.includes("twitter.com") ? "https://twitter.com" : "https://x.com";
    const body = new URLSearchParams({ screen_name: handle }).toString();
    const resp = await fetch(`${origin}/i/api/1.1/blocks/create.json`, {
      method: "POST",
      credentials: "include",
      headers: {
        authorization: `Bearer ${X_BEARER}`,
        "content-type": "application/x-www-form-urlencoded",
        "x-csrf-token": ct0,
        "x-twitter-active-user": "yes",
        "x-twitter-auth-type": "OAuth2Session",
      },
      body,
    });

    if (resp.ok) return { ok: true, method: "api" };
    if (resp.status === 429) return { ok: false, rateLimited: true, reason: "http_429" };
    return { ok: false, reason: `http_${resp.status}` };
  }

  // X recycles timeline nodes, so only click in an article that still shows
  // the account we mean to block.
  function findArticle(job) {
    const all = [job.article, ...document.querySelectorAll('article[data-testid="tweet"]')];
    return all.find((a) => a.isConnected && extractTweet(a)?.handle.toLowerCase() === job.handle);
  }

  async function blockViaDom(article) {
    if (!article) return { ok: false, reason: "detached" };
    const caret = article.querySelector('[data-testid="caret"]');
    if (!caret) return { ok: false, reason: "no_caret" };

    caret.click();
    const blockItem = await waitFor('[data-testid="block"]');
    if (!blockItem) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return { ok: false, reason: "no_block_item" };
    }
    blockItem.click();

    const confirm = await waitFor('[data-testid="confirmationSheetConfirm"]');
    if (!confirm) {
      document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
      return { ok: false, reason: "no_confirm" };
    }
    confirm.click();
    return { ok: true, method: "ui" };
  }

  function send(msg) {
    return new Promise((resolve) => {
      try {
        chrome.runtime.sendMessage(msg, (resp) => {
          if (chrome.runtime.lastError) {
            resolve({ ok: false, error: chrome.runtime.lastError.message });
          } else {
            resolve(resp || { ok: false });
          }
        });
      } catch (err) {
        resolve({ ok: false, error: String(err) });
      }
    });
  }

  const MAX_RATE_LIMIT_RETRIES = 5;

  async function runJob(job) {
    if (backoffMs > 0) await sleep(backoffMs);

    const gate = await send({ type: "may_block", handle: job.handle });
    if (!gate.allowed) {
      seenKeys.delete(job.key);
      return;
    }

    let res;
    try {
      res = await blockViaApi(job.handle);
    } catch (err) {
      res = { ok: false, reason: String(err) };
    }

    if (res.rateLimited) {
      backoffMs = Math.min(backoffMs ? backoffMs * 2 : 15000, 120000);
      job.retries = (job.retries || 0) + 1;
      if (job.retries <= MAX_RATE_LIMIT_RETRIES) {
        queue.unshift(job);
        return;
      }
    } else {
      backoffMs = 0;
    }

    if (!res.ok && !res.rateLimited) {
      const domRes = await blockViaDom(findArticle(job));
      if (domRes.ok) res = domRes;
      else res = { ok: false, reason: `${res.reason} / ${domRes.reason}` };
    }

    if (res.ok && job.hide) {
      seenKeys.set(job.key, "blocked");
      collapseTweet(job.article, job.handle, "blocked");
    }

    await send({
      type: "record_outcome",
      outcome: {
        handle: job.handle,
        tweet_id: job.tweetId,
        snippet: job.snippet,
        status: res.ok ? "blocked" : "failed",
        ts: nowLabel(),
        detail: res.ok ? res.method : res.reason,
      },
    });

    await sleep(job.delayMs || 1500);
  }

  async function drainQueue() {
    if (draining) return;
    draining = true;
    try {
      while (queue.length > 0) {
        // One block at a time across all tabs, so the delay and the 429
        // backoff limit the account's rate, not each tab's.
        await navigator.locks.request("bloodblock-drain", async () => {
          current = queue.shift();
          await runJob(current);
          current = null;
        });
      }
    } finally {
      current = null;
      draining = false;
    }
  }

  chrome.runtime.onMessage.addListener((msg, _sender, sendResponse) => {
    if (msg?.type !== "has_job") return;
    const jobs = current ? [current, ...queue] : queue;
    sendResponse({ has: jobs.some((j) => j.handle === msg.handle) });
  });

  async function inspectArticle(article) {
    if (seenArticles.has(article)) return;
    const info = extractTweet(article);
    if (!info) return;
    seenArticles.add(article);

    const handle = info.handle.toLowerCase();
    const key = info.tweetId ? `${handle}:${info.tweetId}` : `${handle}:${info.text.slice(0, 64)}`;
    if (seenKeys.has(key)) {
      // X rebuilt the node: collapse it again without re-evaluating.
      const label = seenKeys.get(key);
      if (label) collapseTweet(article, handle, label);
      return;
    }
    if (seenKeys.size >= 4000) seenKeys.clear();
    seenKeys.set(key, null);

    const resp = await send({
      type: "eval_tweet",
      candidate: {
        handle: info.handle,
        text: info.text,
        quote_text: info.quoteText,
        tweet_id: info.tweetId,
        self_handle: getSelfHandle(),
        ts: nowLabel(),
      },
    });
    if (!resp?.ok || !resp.decision) {
      // Retry on a later scan.
      seenKeys.delete(key);
      seenArticles.delete(article);
      return;
    }

    const d = resp.decision;
    if (d.action === "block") {
      queue.push({
        key,
        handle: d.handle,
        tweetId: info.tweetId,
        snippet: d.snippet,
        delayMs: d.delay_ms,
        hide: d.hide,
        article,
      });
      drainQueue();
      return;
    }

    let label = null;
    if (d.hide && d.action === "dry_run") label = "would block (dry run)";
    else if (d.hide && d.action === "hide_only") {
      if (d.reason === "already_queued") label = "queued to block";
      else if (d.reason === "gave_up") label = "could not block";
      else label = "blocked";
    }
    if (label) {
      seenKeys.set(key, label);
      collapseTweet(article, d.handle, label);
    }
  }

  // A settings change makes every earlier decision stale: expand and rescan.
  chrome.storage.onChanged.addListener((changes, area) => {
    const change = changes.bloodblock_store;
    if (area !== "local" || !change) return;
    if (JSON.stringify(change.oldValue?.settings) === JSON.stringify(change.newValue?.settings)) return;
    document.querySelectorAll("[data-bloodblock-bar] button").forEach((b) => b.click());
    document
      .querySelectorAll("[data-bloodblock-hidden]")
      .forEach((a) => delete a.dataset.bloodblockHidden);
    seenKeys.clear();
    seenArticles = new WeakSet();
    scan();
  });

  function scan() {
    const articles = document.querySelectorAll('article[data-testid="tweet"]');
    for (const article of articles) inspectArticle(article);
  }

  let scheduled = false;
  const observer = new MutationObserver(() => {
    if (scheduled) return;
    scheduled = true;
    requestAnimationFrame(() => {
      scheduled = false;
      scan();
    });
  });

  observer.observe(document.body || document.documentElement, {
    childList: true,
    subtree: true,
  });
  scan();
})();
