import express from "express";
import { chromium } from "playwright";
import {
  S3Client,
  PutObjectCommand,
  GetObjectCommand,
} from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import { Mutex } from "async-mutex";
import crypto from "crypto";

const PORT = process.env.PORT || 3000;
const REGION = process.env.REGION || "us-east-2";
const BUCKET = process.env.BUCKET;
const API_KEY = process.env.API_KEY;

// Tunables (safe defaults)
const SET_CONTENT_TIMEOUT_MS = Number(process.env.SET_CONTENT_TIMEOUT_MS || 30_000);
const LOAD_TIMEOUT_MS = Number(process.env.LOAD_TIMEOUT_MS || 10_000);
const TOTAL_RENDER_TIMEOUT_MS = Number(process.env.TOTAL_RENDER_TIMEOUT_MS || 60_000);

// Presign expiry: default 4 hours (14400s)
const PRESIGN_EXPIRES_SECONDS = Number(process.env.PRESIGN_EXPIRES_SECONDS || 14_400);

// Optional: block common trackers that can keep network "busy"
const BLOCK_TRACKERS = (process.env.BLOCK_TRACKERS || "false").toLowerCase() === "true";

if (!BUCKET) {
  console.warn("⚠️ BUCKET env var is not set. /render will fail until it is set.");
}
if (!API_KEY) {
  console.warn("⚠️ API_KEY env var is not set. /render will reject all requests (401) unless callers omit x-api-key check.");
}

const s3 = new S3Client({ region: REGION });
const app = express();
const renderMutex = new Mutex();

app.use(express.text({ type: "*/*", limit: "5mb" }));

function withTimeout(promise, ms, label) {
  return Promise.race([
    promise,
    new Promise((_, reject) =>
      setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms)
    ),
  ]);
}

function makeKey() {
  const rand = crypto.randomBytes(8).toString("hex");
  return `screenshots/${Date.now()}-${rand}.png`;
}

function shouldBlockUrl(url) {
  if (!BLOCK_TRACKERS) return false;
  const blocked = [
    "google-analytics.com",
    "googletagmanager.com",
    "doubleclick.net",
    "connect.facebook.net",
    "facebook.com/tr",
    "tiktok.com",
    "pinterest.com",
    "cdn.segment.com",
    "mixpanel.com",
    "hotjar.com",
  ];
  return blocked.some((d) => url.includes(d));
}

// Reuse ONE browser instance (much more stable than launching per request)
let browserPromise = null;

async function getBrowser() {
  if (!browserPromise) {
    browserPromise = chromium.launch({
      headless: true,
      args: ["--no-sandbox", "--disable-setuid-sandbox", "--disable-dev-shm-usage", "--disable-gpu"],
    });
    console.log("✅ Launching Chromium (singleton)...");
  }
  return browserPromise;
}

async function restartBrowser() {
  try {
    if (browserPromise) {
      const b = await browserPromise;
      await b.close();
    }
  } catch (e) {
    console.warn("⚠️ Error closing browser during restart:", e?.message || e);
  } finally {
    browserPromise = null;
  }
  return getBrowser();
}

app.post("/render", async (req, res) => {
  if (req.get("x-api-key") !== API_KEY) {
    return res.status(401).json({ error: "Unauthorized" });
  }

  const html = req.body?.toString();
  if (!html) return res.status(400).json({ error: "Missing HTML" });
  if (!BUCKET) return res.status(500).json({ error: "Server misconfigured: BUCKET not set" });

  let release;
  let page;

  try {
    release = await renderMutex.acquire();

    // Total guard: prevents one stuck render from blocking the queue until n8n hits 300s
    const { url } = await withTimeout(
      (async () => {
        const browser = await getBrowser();
        page = await browser.newPage();

        // Never let page waits hang forever
        page.setDefaultTimeout(SET_CONTENT_TIMEOUT_MS);
        page.setDefaultNavigationTimeout(SET_CONTENT_TIMEOUT_MS);

        // Debug: log failing/4xx requests so you can identify bad assets
        page.on("requestfailed", (r) => {
          console.warn("REQ FAILED", r.url(), r.failure());
        });
        page.on("response", (r) => {
          if (r.status() >= 400) console.warn("HTTP", r.status(), r.url());
        });

        // Optional tracker blocking
        await page.route("**/*", (route) => {
          const url = route.request().url();
          if (shouldBlockUrl(url)) return route.abort();
          return route.continue();
        });

        // IMPORTANT: do NOT use "networkidle" for email HTML
        await withTimeout(
          page.setContent(html, { waitUntil: "domcontentloaded" }),
          SET_CONTENT_TIMEOUT_MS,
          "setContent(domcontentloaded)"
        );

        // Best-effort resource loading, but cap the wait
        await page.waitForLoadState("load", { timeout: LOAD_TIMEOUT_MS }).catch(() => {});
        await page.waitForTimeout(250);

        const png = await page.screenshot({ fullPage: true });

        const key = makeKey();

        await s3.send(
          new PutObjectCommand({
            Bucket: BUCKET,
            Key: key,
            Body: png,
            ContentType: "image/png",
          })
        );

        const signedUrl = await getSignedUrl(
          s3,
          new GetObjectCommand({ Bucket: BUCKET, Key: key }),
          { expiresIn: PRESIGN_EXPIRES_SECONDS } // default 4 hours
        );

        return { url: signedUrl };
      })(),
      TOTAL_RENDER_TIMEOUT_MS,
      "render total"
    );

    return res.json({ url });
  } catch (err) {
    console.error("❌ Render error:", err);

    // If we timed out or chromium got into a bad state, recycle it.
    const msg = err?.message || "";
    if (
      msg.includes("timed out") ||
      msg.includes("Target closed") ||
      msg.includes("Browser closed") ||
      msg.includes("Navigation")
    ) {
      await restartBrowser();
    }

    return res.status(500).json({ error: msg });
  } finally {
    try {
      if (page) await page.close();
    } catch (_) {}
    if (release) release();
  }
});

app.listen(PORT, () => console.log(`✅ Server running on port ${PORT}`));