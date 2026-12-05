import { Router, type Request, type Response } from "express";
import * as cheerio from "cheerio";
import { pool, query } from "../lib/db";
import { driveConfig, DriveImportError, folderIdFromLink, listDriveImages, checkDriveImage, downloadDriveImage, saveDriveImage, driveSourceUrl, validDriveId } from "../lib/drive-product-import";

const router = Router();
router.use("/product-hunting", (req: Request, res: Response, next) => {
  if (req.session?.role !== "admin") return res.status(403).json({error:"صفحة صيد المنتجات متاحة للأدمن فقط"});
  next();
});
const STATUSES = new Set(["new", "reviewing", "interested", "sample", "needs_price", "imported", "rejected"]);

type ProductMedia = {
  type: "image" | "video";
  url: string;
  thumbnail_url?: string | null;
  mime_type?: string;
};

type WebScrape = {
  title?: string | null;
  description?: string | null;
  image_url?: string | null;
  media?: ProductMedia[];
  target_price_egp?: number | null;
  scrape_source?: string;
};

type TelegramScrape = WebScrape & {
  title?: string | null;
  description?: string | null;
  image_url?: string | null;
  media?: ProductMedia[];
  channel_name?: string | null;
  target_price_egp?: number | null;
  scrape_source?: string;
  media_from_post_id?: string | null;
};

async function ensureTable() {
  await query(`
    CREATE TABLE IF NOT EXISTS product_hunting_items (
      id SERIAL PRIMARY KEY,
      source_url TEXT NOT NULL,
      normalized_url TEXT NOT NULL UNIQUE,
      source_type VARCHAR(30) NOT NULL DEFAULT 'telegram',
      title TEXT,
      description TEXT,
      image_url TEXT,
      media JSONB NOT NULL DEFAULT '[]'::jsonb,
      channel_name TEXT,
      status VARCHAR(30) NOT NULL DEFAULT 'new',
      is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
      archived_at TIMESTAMPTZ,
      category VARCHAR(100),
      notes TEXT,
      supplier_url TEXT,
      target_price_egp NUMERIC(12,2),
      cost_price NUMERIC(12,2),
      cost_currency VARCHAR(10) DEFAULT 'CNY',
      added_by_user_id INT REFERENCES users(id),
      added_by_name VARCHAR(100),
      created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
    )
  `);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS supplier_url TEXT`);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS target_price_egp NUMERIC(12,2)`);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS cost_price NUMERIC(12,2)`);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS cost_currency VARCHAR(10) DEFAULT 'CNY'`);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS media JSONB NOT NULL DEFAULT '[]'::jsonb`);
  await query(`ALTER TABLE product_hunting_items ADD COLUMN IF NOT EXISTS archived_at TIMESTAMPTZ`);
  await query(`CREATE INDEX IF NOT EXISTS idx_product_hunting_status ON product_hunting_items(status)`);
  await query(`CREATE INDEX IF NOT EXISTS idx_product_hunting_created ON product_hunting_items(created_at DESC)`);
}

function normalizeUrl(raw: string) {
  try {
    const u = new URL(raw.trim());
    u.hash = "";
    for (const key of ["utm_source", "utm_medium", "utm_campaign", "utm_content", "utm_term", "fbclid"]) {
      u.searchParams.delete(key);
    }
    return u.toString().replace(/\/$/, "");
  } catch {
    return raw.trim();
  }
}

function decodeHtml(value: string) {
  return value
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">");
}

function stripHtml(value: string) {
  return decodeHtml(value)
    .replace(/<br\s*\/?\s*>/gi, "\n")
    .replace(/<[^>]+>/g, " ")
    .replace(/[ \t]+/g, " ")
    .replace(/\n\s+/g, "\n")
    .trim();
}

function meta(html: string, key: string) {
  const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const patterns = [
    new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']*)["'][^>]*>`, "i"),
    new RegExp(`<meta[^>]+content=["']([^"']*)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`, "i"),
  ];
  for (const pattern of patterns) {
    const m = html.match(pattern);
    if (m?.[1]) return decodeHtml(m[1].trim());
  }
  return null;
}

function extractMessageText(html: string) {
  const m = html.match(/<div[^>]+class=["'][^"']*tgme_widget_message_text[^"']*["'][^>]*>([\s\S]*?)<\/div>/i);
  return m?.[1] ? stripHtml(m[1]) : null;
}

function extractEgpPrice(text?: string | null) {
  if (!text) return null;
  const patterns = [
    /(?:EGP|ج\.م|جنيه)\s*[:\-]?\s*([0-9][0-9,]*(?:\.[0-9]+)?)/i,
    /([0-9][0-9,]*(?:\.[0-9]+)?)\s*(?:EGP|ج\.م|جنيه)/i,
  ];
  for (const pattern of patterns) {
    const m = text.match(pattern);
    if (m?.[1]) {
      const value = Number(m[1].replace(/,/g, ""));
      if (Number.isFinite(value) && value > 0 && value < 1000000) return value;
    }
  }
  return null;
}


function absoluteUrl(raw: string | undefined | null, baseUrl: string) {
  if (!raw) return null;
  const value = decodeHtml(String(raw)).replace(/\\\//g, "/").trim().replace(/^['"]|['"]$/g, "");
  if (!value || value.startsWith("data:") || value.startsWith("blob:")) return null;
  try {
    const resolved = new URL(value, baseUrl);
    if (!["http:", "https:"].includes(resolved.protocol)) return null;
    return resolved.toString();
  } catch {
    return null;
  }
}

function jsonLdObjects(value: unknown): any[] {
  if (!value) return [];
  if (Array.isArray(value)) return value.flatMap(jsonLdObjects);
  if (typeof value !== "object") return [];
  const obj = value as Record<string, unknown>;
  const graph = Array.isArray(obj["@graph"]) ? (obj["@graph"] as unknown[]) : [];
  return [obj, ...graph.flatMap(jsonLdObjects)];
}

function productJsonLd(html: string) {
  const $ = cheerio.load(html);
  const objects: any[] = [];
  $('script[type="application/ld+json"]').each((_i, el) => {
    const raw = $(el).text().trim();
    if (!raw) return;
    try {
      objects.push(...jsonLdObjects(JSON.parse(raw)));
    } catch {
      // Ignore invalid structured data and continue with meta/DOM fallbacks.
    }
  });
  return objects.find((obj) => {
    const type = obj?.["@type"];
    return type === "Product" || (Array.isArray(type) && type.includes("Product"));
  }) ?? null;
}

function extractOffer(product: any) {
  const offers = Array.isArray(product?.offers) ? product.offers : product?.offers ? [product.offers] : [];
  const offer = offers.find((x: any) => x && typeof x === "object") ?? null;
  if (!offer) return { price: null as number | null, currency: null as string | null };
  const raw = offer.price ?? offer.lowPrice ?? offer.highPrice;
  const price = Number(String(raw ?? "").replace(/[^0-9.,-]/g, "").replace(/,/g, ""));
  return {
    price: Number.isFinite(price) && price > 0 ? price : null,
    currency: typeof offer.priceCurrency === "string" ? offer.priceCurrency.toUpperCase() : null,
  };
}

function genericProductMedia(html: string, baseUrl: string, product: any, fallbackImage?: string | null) {
  const $ = cheerio.load(html);
  const media: ProductMedia[] = [];
  const seen = new Set<string>();
  const add = (type: "image" | "video", raw: string | null | undefined, thumbnail?: string | null) => {
    const url = absoluteUrl(raw, baseUrl);
    if (!url || seen.has(url)) return;
    if (/\.svg(?:\?|$)/i.test(url)) return;
    seen.add(url);
    media.push({ type, url, thumbnail_url: absoluteUrl(thumbnail, baseUrl) });
  };

  const structuredImages = Array.isArray(product?.image) ? product.image : product?.image ? [product.image] : [];
  for (const image of structuredImages) {
    if (typeof image === "string") add("image", image);
    else if (image && typeof image === "object") add("image", image.url ?? image.contentUrl);
  }
  add("image", fallbackImage);

  const imageSelectors = [
    '[itemprop="image"]',
    '.o_wsale_product_images img',
    '.o_product_image img',
    '.product_detail img',
    '.product-image img',
    '.product-gallery img',
    '.product__media img',
    'main img',
  ].join(",");
  $(imageSelectors).each((_i, el) => {
    const node = $(el);
    add("image", node.attr("data-zoom") || node.attr("data-src") || node.attr("data-lazy-src") || node.attr("src"));
    const srcset = node.attr("srcset") || node.attr("data-srcset");
    if (srcset) {
      const best = srcset.split(",").map(x => x.trim().split(/\s+/)[0]).filter(Boolean).pop();
      add("image", best);
    }
  });

  $('video, video source').each((_i, el) => {
    const node = $(el);
    const video = node.attr("src") || node.attr("data-src");
    const poster = node.is("video") ? node.attr("poster") : node.closest("video").attr("poster");
    add("video", video, poster || fallbackImage);
  });

  return media.slice(0, 30);
}

async function scrapePublicProduct(rawUrl: string): Promise<WebScrape> {
  try {
    const response = await fetch(rawUrl, {
      redirect: "follow",
      signal: AbortSignal.timeout(15000),
      headers: {
        "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
        "accept-language": "ar-EG,ar;q=0.9,en-US;q=0.8,en;q=0.7",
        accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
    });
    if (!response.ok) return {};
    const contentType = response.headers.get("content-type") || "";
    if (!contentType.includes("text/html") && !contentType.includes("application/xhtml+xml")) return {};
    const html = await response.text();
    if (!html) return {};

    const finalUrl = response.url || rawUrl;
    const product = productJsonLd(html);
    const $ = cheerio.load(html);
    const offer = extractOffer(product);

    const title =
      (typeof product?.name === "string" ? product.name.trim() : "") ||
      meta(html, "og:title") ||
      $('h1[itemprop="name"], h1').first().text().trim() ||
      $('title').first().text().trim() ||
      null;

    const description =
      (typeof product?.description === "string" ? stripHtml(product.description) : "") ||
      meta(html, "og:description") ||
      meta(html, "description") ||
      $('[itemprop="description"]').first().text().trim() ||
      null;

    const structuredImage = Array.isArray(product?.image) ? product.image[0] : product?.image;
    const imageCandidate =
      (typeof structuredImage === "string" ? structuredImage : structuredImage?.url ?? structuredImage?.contentUrl) ||
      meta(html, "og:image") ||
      $('[itemprop="image"]').first().attr("content") ||
      $('[itemprop="image"]').first().attr("src") ||
      null;
    const imageUrl = absoluteUrl(imageCandidate, finalUrl);
    const media = genericProductMedia(html, finalUrl, product, imageUrl);

    let targetPriceEgp: number | null = null;
    if (offer.price && offer.currency === "EGP") targetPriceEgp = offer.price;
    if (!targetPriceEgp) {
      const bodyPrice = extractEgpPrice([description, $('body').text().slice(0, 20000)].filter(Boolean).join(" "));
      if (bodyPrice) targetPriceEgp = bodyPrice;
    }

    return {
      title: title ? decodeHtml(title).replace(/\s+/g, " ").trim() : null,
      description: description ? decodeHtml(description).replace(/\s+/g, " ").trim() : null,
      image_url: imageUrl ?? media.find(m => m.type === "image")?.url ?? null,
      media,
      target_price_egp: targetPriceEgp,
      scrape_source: product ? "json-ld+page" : "page-meta",
    };
  } catch (error) {
    console.error("product page scrape failed", { rawUrl, error });
    return {};
  }
}

function cleanMediaUrl(raw: string | undefined | null) {
  if (!raw) return null;
  let value = decodeHtml(raw).replace(/\\\//g, "/").trim();
  value = value.replace(/^['"]|['"]$/g, "");
  try { value = decodeURIComponent(value); } catch { /* keep original */ }
  if (!/^https?:\/\//i.test(value)) return null;
  return value;
}

function pushMedia(target: ProductMedia[], seen: Set<string>, item: ProductMedia) {
  const url = cleanMediaUrl(item.url);
  if (!url || seen.has(url)) return;
  seen.add(url);
  target.push({ type: item.type, url, thumbnail_url: cleanMediaUrl(item.thumbnail_url) });
}

function extractTelegramMedia(html: string, fallbackImage?: string | null): ProductMedia[] {
  const media: ProductMedia[] = [];
  const seen = new Set<string>();
  if (fallbackImage) pushMedia(media, seen, { type: "image", url: fallbackImage });

  for (const match of html.matchAll(/background-image\s*:\s*url\(([^)]+)\)/gi)) {
    const raw = match[1].replace(/&quot;/g, '"').replace(/&#39;/g, "'").trim().replace(/^['"]|['"]$/g, "");
    if (/cdn\d*\.telegram-cdn|cdn\d*\.telesco|telegram/i.test(raw) || /^https?:\/\//i.test(raw)) {
      pushMedia(media, seen, { type: "image", url: raw });
    }
  }

  for (const match of html.matchAll(/<img\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    const src = match[1];
    if (/telegram|cdn|telesco/i.test(src)) pushMedia(media, seen, { type: "image", url: src });
  }

  for (const match of html.matchAll(/<(?:video|source)\b[^>]*\bsrc=["']([^"']+)["'][^>]*>/gi)) {
    pushMedia(media, seen, { type: "video", url: match[1], thumbnail_url: fallbackImage });
  }

  for (const match of html.matchAll(/(?:src|data-video|data-src)[\\"'=:\s]+(https?:\\?\/\\?\/[^\s"'<>]+?\.(?:mp4|webm)(?:\?[^\s"'<>]*)?)/gi)) {
    pushMedia(media, seen, { type: "video", url: match[1], thumbnail_url: fallbackImage });
  }

  return media.slice(0, 30);
}

function hasMessageMediaMarkup(html: string) {
  return /tgme_widget_message_(?:photo|video)|<video\b|<source\b|background-image\s*:\s*url\(/i.test(html);
}

async function fetchTelegramHtml(url: URL) {
  const response = await fetch(url.toString(), {
    redirect: "follow",
    signal: AbortSignal.timeout(10000),
    headers: {
      "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/131 Safari/537.36",
      "accept-language": "ar,en-US;q=0.9,en;q=0.8",
      accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
    },
  });
  return response.ok ? await response.text() : "";
}

function targetMessageSnippet(html: string, channel: string, postId: string) {
  if (!html) return "";
  const needles = [
    `data-post=\"${channel}/${postId}\"`,
    `data-post='${channel}/${postId}'`,
    `data-post=\"${channel.toLowerCase()}/${postId}\"`,
  ];
  let at = -1;
  for (const needle of needles) {
    at = html.toLowerCase().indexOf(needle.toLowerCase());
    if (at >= 0) break;
  }
  if (at < 0) return "";

  const wrapperToken = "tgme_widget_message_wrap";
  let start = html.lastIndexOf(wrapperToken, at);
  if (start < 0) start = Math.max(0, at - 8000);
  else start = Math.max(0, html.lastIndexOf("<", start));
  let end = html.indexOf(wrapperToken, at + 1);
  if (end < 0) end = Math.min(html.length, at + 50000);
  else end = Math.max(at + 1, html.lastIndexOf("<", end));
  return html.slice(start, end);
}

async function scrapePostMediaOnly(channel: string, postId: string): Promise<ProductMedia[]> {
  const embed = new URL(`https://t.me/${channel}/${postId}`);
  embed.searchParams.set("embed", "1");
  embed.searchParams.set("mode", "tme");
  const publicPreview = new URL(`https://t.me/s/${channel}/${postId}`);

  const results = await Promise.allSettled([
    fetchTelegramHtml(embed),
    fetchTelegramHtml(publicPreview),
  ]);
  const embedHtml = results[0].status === "fulfilled" ? results[0].value : "";
  const previewHtml = results[1].status === "fulfilled" ? results[1].value : "";
  const previewTarget = targetMessageSnippet(previewHtml, channel, postId);
  const usefulHtml = [embedHtml, previewTarget].filter(Boolean).join("\n");
  if (!usefulHtml || !hasMessageMediaMarkup(usefulHtml)) return [];

  const ogImage = meta(embedHtml, "og:image");
  return extractTelegramMedia(usefulHtml, ogImage);
}

async function findPreviousTelegramMedia(channel: string, currentPostId: string) {
  const current = Number(currentPostId);
  if (!Number.isFinite(current) || current <= 1) return { media: [] as ProductMedia[], postId: null as string | null };

  // Telegram message IDs can have gaps, so search backwards rather than assuming n-1 exists.
  for (let offset = 1; offset <= 12; offset += 1) {
    const candidate = String(current - offset);
    if (Number(candidate) <= 0) break;
    try {
      const media = await scrapePostMediaOnly(channel, candidate);
      if (media.length > 0) return { media, postId: candidate };
    } catch { /* continue looking backwards */ }
  }
  return { media: [] as ProductMedia[], postId: null as string | null };
}

async function scrapePublicTelegram(rawUrl: string): Promise<TelegramScrape> {
  let parsed: URL;
  try { parsed = new URL(rawUrl); } catch { return {}; }
  const host = parsed.hostname.toLowerCase();
  if (!["t.me", "www.t.me", "telegram.me", "www.telegram.me"].includes(host)) return {};

  const parts = parsed.pathname.split("/").filter(Boolean);
  if (parts[0] === "s") parts.shift();
  const channel = parts[0] ?? "";
  const postId = parts[1] ?? "";
  if (!channel || !/^\d+$/.test(postId)) return { channel_name: channel || null };

  try {
    const direct = new URL(`https://t.me/${channel}/${postId}`);
    const embed = new URL(`https://t.me/${channel}/${postId}`);
    embed.searchParams.set("embed", "1");
    embed.searchParams.set("mode", "tme");
    const publicPreview = new URL(`https://t.me/s/${channel}/${postId}`);

    const results = await Promise.allSettled([
      fetchTelegramHtml(direct),
      fetchTelegramHtml(embed),
      fetchTelegramHtml(publicPreview),
    ]);
    const directHtml = results[0].status === "fulfilled" ? results[0].value : "";
    const embedHtml = results[1].status === "fulfilled" ? results[1].value : "";
    const previewHtml = results[2].status === "fulfilled" ? results[2].value : "";
    const previewTarget = targetMessageSnippet(previewHtml, channel, postId);

    const usefulHtml = [embedHtml, previewTarget, directHtml].filter(Boolean).join("\n");
    if (!usefulHtml) return { channel_name: channel };

    const title = meta(directHtml, "og:title") ?? meta(embedHtml, "og:title") ?? `Telegram • @${channel}`;
    const description =
      meta(directHtml, "og:description") ??
      meta(embedHtml, "og:description") ??
      extractMessageText(previewTarget) ??
      extractMessageText(embedHtml);
    const ogImage = meta(directHtml, "og:image") ?? meta(embedHtml, "og:image");

    // Do not treat a generic OG/channel image as product media for a text-only post.
    let media = hasMessageMediaMarkup([embedHtml, previewTarget].filter(Boolean).join("\n"))
      ? extractTelegramMedia([embedHtml, previewTarget].filter(Boolean).join("\n"), ogImage)
      : [];
    let mediaFromPostId: string | null = null;

    // Product hunters often post the text immediately after the media post.
    // Preserve THIS post's text/details, but borrow media from the nearest prior post with media.
    if (media.length === 0) {
      const previous = await findPreviousTelegramMedia(channel, postId);
      media = previous.media;
      mediaFromPostId = previous.postId;
    }

    const cover = media.find((m) => m.type === "image")?.url ?? media.find((m) => m.thumbnail_url)?.thumbnail_url ?? null;

    return {
      title,
      description,
      image_url: cover,
      media,
      channel_name: channel,
      target_price_egp: extractEgpPrice(description),
      scrape_source: mediaFromPostId ? `previous-post:${mediaFromPostId}` : previewTarget ? "public-preview" : embedHtml ? "embed" : "direct",
      media_from_post_id: mediaFromPostId,
    };
  } catch (error) {
    console.error("telegram scrape failed", { rawUrl, error });
    return { channel_name: channel };
  }
}

async function refreshExistingTelegram(id: number, sourceUrl: string) {
  const scraped = await scrapePublicTelegram(sourceUrl);
  const media = Array.isArray(scraped.media) ? scraped.media : [];
  const rows = await query(
    `UPDATE product_hunting_items SET
       title = COALESCE(NULLIF(title, ''), $1),
       description = COALESCE(NULLIF(description, ''), $2),
       image_url = COALESCE($3, image_url),
       media = CASE WHEN jsonb_array_length($4::jsonb) > 0 THEN $4::jsonb || COALESCE((SELECT jsonb_agg(m.value) FROM jsonb_array_elements(COALESCE(media,'[]'::jsonb)) m(value) WHERE m.value->>'url' LIKE '/api/storage/objects/uploads/%' AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements($4::jsonb) n(value) WHERE n.value->>'url'=m.value->>'url')), '[]'::jsonb) ELSE media END,
       channel_name = COALESCE($5, channel_name),
       target_price_egp = COALESCE(target_price_egp, $6),
       updated_at = NOW()
     WHERE id = $7 RETURNING *`,
    [
      scraped.title ?? null,
      scraped.description ?? null,
      scraped.image_url ?? null,
      JSON.stringify(media),
      scraped.channel_name ?? null,
      scraped.target_price_egp ?? null,
      id,
    ],
  );
  return { item: rows[0], media_count: media.length, scraped };
}


function driveError(res:Response,error:unknown) {
  if(error instanceof DriveImportError)return res.status(error.status).json({error:error.message});
  console.error("drive product import error",error instanceof Error?error.name:"unknown");
  return res.status(500).json({error:"تعذر إتمام الاستيراد من Google Drive. حاول مرة أخرى."});
}
router.get("/product-hunting/drive/config", (_req,res)=>res.json(driveConfig()));
router.post("/product-hunting/drive/list", async(req,res)=>{
  try {
    await ensureTable();
    const folderId=folderIdFromLink(String(req.body?.folder_url??""));
    const token=typeof req.body?.page_token==="string"?req.body.page_token:undefined;
    if(token&&token.length>2000)throw new DriveImportError("رمز الصفحة غير صالح");
    const result=await listDriveImages(folderId,token);
    const urls=result.files.map(f=>driveSourceUrl(f.id));
    const existing=await query<{normalized_url:string}>("SELECT normalized_url FROM product_hunting_items WHERE normalized_url=ANY($1::text[])",[urls]);
    const found=new Set(existing.map(f=>f.normalized_url));
    res.json({...result,folder_id:folderId,files:result.files.map(f=>({...f,imported:found.has(driveSourceUrl(f.id))}))});
  }catch(error){return driveError(res,error);}
});
router.get("/product-hunting/drive/preview/:folderId/:fileId", async(req,res)=>{
  try{
    const file=await checkDriveImage(String(req.params.folderId),String(req.params.fileId));
    const bytes=await downloadDriveImage(file);
    res.set({"Content-Type":file.mimeType,"Cache-Control":"private, max-age=300","X-Content-Type-Options":"nosniff"});
    res.send(bytes);
  }catch(error){return driveError(res,error);}
});
router.post("/product-hunting/drive/import",async(req,res)=>{
  let stored: Awaited<ReturnType<typeof saveDriveImage>>|undefined;
  let committed=false;
  try{
    await ensureTable();
    const folderId=String(req.body?.folder_id??""),fileId=String(req.body?.file_id??"");
    if(!validDriveId(folderId)||!validDriveId(fileId))throw new DriveImportError("معرف الملف أو الفولدر غير صالح");
    const source=driveSourceUrl(fileId);
    const existing=await query<{id:number}>("SELECT id FROM product_hunting_items WHERE normalized_url=$1",[source]);
    if(existing.length)return res.json({duplicate:true,id:existing[0].id});
    const file=await checkDriveImage(folderId,fileId);
    const bytes=await downloadDriveImage(file);
    const code=file.name.replace(/\.[^.]+$/,"").trim()||fileId;
    let title=code,category:string|null=null,ai_named=false;
    if(req.body?.suggest_name===true){
      try{
        const {anthropic}=await import("@workspace/integrations-anthropic-ai");
        const output=await anthropic.messages.create({model:"claude-haiku-4-5",max_tokens:150,messages:[{role:"user",content:[{type:"image",source:{type:"base64",media_type:file.mimeType as "image/jpeg"|"image/png"|"image/webp"|"image/gif",data:bytes.toString("base64")}},{type:"text",text:"Identify the visible product. Return only JSON with title (short Egyptian Arabic product name) and category (Arabic). Do not infer brand, price, or unsupported features. If unclear return empty title."}]}]},{timeout:18000,maxRetries:0});
        const answer=output.content.find(b=>b.type==="text");
        if(answer?.type==="text"){
          const match=answer.text.match(/\{[\s\S]*\}/);
          if(match){const data=JSON.parse(match[0]);if(typeof data.title==="string"&&data.title.trim()){title=data.title.trim().slice(0,200);ai_named=true;}if(typeof data.category==="string")category=data.category.trim().slice(0,100)||null;}
        }
      }catch{/* Optional naming must never prevent import. */}
    }
    stored=await saveDriveImage(bytes);
    const rows=await query<{id:number}>(`INSERT INTO product_hunting_items
      (source_url,normalized_url,source_type,title,image_url,media,category,notes,added_by_user_id,added_by_name)
      VALUES($1,$1,'google_drive',$2,$3,$4::jsonb,$5,$6,$7,$8)
      ON CONFLICT(normalized_url) DO NOTHING RETURNING id`,
      [source,title,stored.url,JSON.stringify([{type:"image",url:stored.url}]),category,"كود المورد: "+code+" | اسم الملف: "+file.name,req.session!.userId,req.session!.username]);
    if(!rows.length){await stored.cleanup().catch(()=>{});stored=undefined;return res.json({duplicate:true});}
    committed=true;
    return res.status(201).json({id:rows[0].id,duplicate:false,ai_named});
  }catch(error){
    if(stored&&!committed)await stored.cleanup().catch(()=>{});
    return driveError(res,error);
  }
});

router.get("/product-hunting", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const status = typeof req.query.status === "string" ? req.query.status : "";
    const q = typeof req.query.q === "string" ? req.query.q.trim() : "";
    const favorite = req.query.favorite === "true";
    const params: unknown[] = [];
    const archived = req.query.archived === "true";
    const archiveScope = archived ? "archived_at IS NOT NULL" : "archived_at IS NULL";
    const where: string[] = [archiveScope];

    if (status && STATUSES.has(status)) {
      params.push(status);
      where.push(`status = $${params.length}`);
    }
    if (q) {
      params.push(`%${q}%`);
      where.push(`(COALESCE(title,'') ILIKE $${params.length} OR COALESCE(description,'') ILIKE $${params.length} OR source_url ILIKE $${params.length} OR COALESCE(channel_name,'') ILIKE $${params.length} OR COALESCE(category,'') ILIKE $${params.length} OR COALESCE(notes,'') ILIKE $${params.length})`);
    }
    if (favorite) where.push("is_favorite = TRUE");

    const rows = await query(
      `SELECT * FROM product_hunting_items ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY is_favorite DESC, created_at DESC LIMIT 500`,
      params,
    );
    const statsRows = await query<{ status: string; count: string }>(`SELECT status, COUNT(*)::text AS count FROM product_hunting_items WHERE ${archiveScope} GROUP BY status`);
    const favorites = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM product_hunting_items WHERE ${archiveScope} AND is_favorite = TRUE`);
    const total = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM product_hunting_items WHERE ${archiveScope}`);
    const archives = await query<{ count: string }>(`SELECT COUNT(*)::text AS count FROM product_hunting_items WHERE archived_at IS NOT NULL`);
    const stats: Record<string, number> = { total: Number(total[0]?.count ?? 0), favorites: Number(favorites[0]?.count ?? 0), archived: Number(archives[0]?.count ?? 0) };
    for (const row of statsRows) stats[row.status] = Number(row.count);
    res.json({ items: rows, stats });
  } catch (error) {
    console.error("product-hunting list error", error);
    res.status(500).json({ error: "تعذر تحميل المنتجات" });
  }
});

router.post("/product-hunting", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const sourceUrl = String(req.body?.source_url ?? "").trim();
    if (!sourceUrl) return res.status(400).json({ error: "رابط المنتج مطلوب" });
    try { new URL(sourceUrl); } catch { return res.status(400).json({ error: "الرابط غير صالح" }); }

    const normalized = normalizeUrl(sourceUrl);
    const existing = await query<{ id: number; source_type: string; source_url: string }>(
      `SELECT id, source_type, source_url FROM product_hunting_items WHERE normalized_url = $1 LIMIT 1`,
      [normalized],
    );

    if (existing[0]) {
      if (existing[0].source_type === "telegram") {
        const refreshed = await refreshExistingTelegram(existing[0].id, existing[0].source_url);
        return res.status(200).json({
          item: refreshed.item,
          duplicate: true,
          refreshed: true,
          scraped: refreshed.media_count > 0 || Boolean(refreshed.scraped.description || refreshed.scraped.image_url),
          media_count: refreshed.media_count,
          media_from_post_id: refreshed.scraped.media_from_post_id ?? null,
        });
      }
      return res.status(409).json({ error: "المنتج مضاف بالفعل" });
    }

    const parsed = new URL(sourceUrl);
    const host = parsed.hostname.toLowerCase();
    const sourceType = host.includes("t.me") || host.includes("telegram.me") ? "telegram" : host.includes("tiktok") ? "tiktok" : host.includes("aliexpress") ? "aliexpress" : host.includes("odoo.com") ? "odoo" : "other";
    const scraped: TelegramScrape | WebScrape = sourceType === "telegram" ? await scrapePublicTelegram(sourceUrl) : await scrapePublicProduct(sourceUrl);
    const scrapedMedia = Array.isArray(scraped.media) ? scraped.media : [];

    const userId = req.session?.userId ?? null;
    let addedByName: string | null = null;
    if (userId) {
      const users = await query<{ username: string }>(`SELECT username FROM users WHERE id = $1 LIMIT 1`, [userId]);
      addedByName = users[0]?.username ?? null;
    }

    const rows = await query(
      `INSERT INTO product_hunting_items
       (source_url, normalized_url, source_type, title, description, image_url, media, channel_name, category, notes, supplier_url, target_price_egp, cost_price, cost_currency, added_by_user_id, added_by_name)
       VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8,$9,$10,$11,$12,$13,$14,$15,$16)
       RETURNING *`,
      [
        sourceUrl,
        normalized,
        sourceType,
        scraped.title ?? req.body?.title ?? null,
        scraped.description ?? req.body?.description ?? null,
        scraped.image_url ?? req.body?.image_url ?? null,
        JSON.stringify(scrapedMedia),
        (scraped as TelegramScrape).channel_name ?? null,
        req.body?.category ?? null,
        req.body?.notes ?? null,
        req.body?.supplier_url ?? null,
        scraped.target_price_egp ?? req.body?.target_price_egp ?? null,
        req.body?.cost_price ?? null,
        req.body?.cost_currency ?? "CNY",
        userId,
        addedByName,
      ],
    );
    res.status(201).json({
      item: rows[0],
      scraped: Boolean(scraped.title || scraped.image_url || scraped.description || scrapedMedia.length),
      media_count: scrapedMedia.length,
      source_type: sourceType,
      media_from_post_id: "media_from_post_id" in scraped ? scraped.media_from_post_id ?? null : null,
    });
  } catch (error) {
    console.error("product-hunting create error", error);
    res.status(500).json({ error: "تعذر إضافة المنتج" });
  }
});

router.post("/product-hunting/:id/refresh", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "رقم المنتج غير صالح" });
    const current = await query<{ source_url: string; source_type: string }>(
      `SELECT source_url, source_type FROM product_hunting_items WHERE id = $1 LIMIT 1`,
      [id],
    );
    if (!current[0]) return res.status(404).json({ error: "المنتج غير موجود" });
    if (current[0].source_type !== "telegram") return res.status(400).json({ error: "تحديث الوسائط التلقائي متاح حاليًا لروابط Telegram" });

    const refreshed = await refreshExistingTelegram(id, current[0].source_url);
    res.json({ item: refreshed.item, media_count: refreshed.media_count, media_from_post_id: refreshed.scraped.media_from_post_id ?? null });
  } catch (error) {
    console.error("product-hunting refresh error", error);
    res.status(500).json({ error: "تعذر تحديث وسائط Telegram" });
  }
});


router.post("/product-hunting/bulk", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const {ids, action, status, confirm_delete} = req.body ?? {};
    if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 || !ids.every((id:unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647)) {
      return res.status(400).json({error:"اختر من 1 إلى 500 منتج صالح"});
    }
    const unique = [...new Set<number>(ids)];
    let rows:{id:number}[];
    switch(action) {
      case "status":
        if(typeof status !== "string" || !STATUSES.has(status))return res.status(400).json({error:"الحالة غير صالحة"});
        rows=await query<{id:number}>("UPDATE product_hunting_items SET status=$2, updated_at=NOW() WHERE id=ANY($1::int[]) RETURNING id",[unique,status]);
        break;
      case "archive":
        rows=await query<{id:number}>("UPDATE product_hunting_items SET archived_at=NOW(), updated_at=NOW() WHERE id=ANY($1::int[]) AND archived_at IS NULL RETURNING id",[unique]);
        break;
      case "restore":
        rows=await query<{id:number}>("UPDATE product_hunting_items SET archived_at=NULL, updated_at=NOW() WHERE id=ANY($1::int[]) AND archived_at IS NOT NULL RETURNING id",[unique]);
        break;
      case "delete":
        if(confirm_delete!==true)return res.status(400).json({error:"الحذف النهائي يحتاج تأكيداً"});
        rows=await query<{id:number}>("DELETE FROM product_hunting_items WHERE id=ANY($1::int[]) RETURNING id",[unique]);
        break;
      default:
        return res.status(400).json({error:"الإجراء غير صالح"});
    }
    return res.json({ok:true,count:rows.length,ids:rows.map(r=>r.id)});
  }catch(error){
    console.error("product hunting bulk error",error instanceof Error?error.name:"unknown");
    return res.status(500).json({error:"تعذر تنفيذ الإجراء الجماعي. لم يتم تأكيد أي تغيير."});
  }
});


router.post("/product-hunting/bulk-tasks", async (req: Request, res: Response) => {
  const { ids, team_id, store_name, task_title, deadline, notes, request_id } = req.body ?? {};
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 500 ||
      !ids.every((id: unknown) => typeof id === "number" && Number.isSafeInteger(id) && id > 0 && id <= 2147483647) ||
      !Number.isSafeInteger(team_id) || team_id <= 0 || team_id > 2147483647 ||
      typeof store_name !== "string" || !store_name.trim() || store_name.length > 200 ||
      typeof task_title !== "string" || !task_title.trim() || task_title.length > 200 ||
      typeof deadline !== "string" || !Number.isFinite(Date.parse(deadline)) ||
      typeof request_id !== "string" || !/^[0-9a-f-]{36}$/i.test(request_id) ||
      (notes != null && (typeof notes !== "string" || notes.length > 10000))) {
    return res.status(400).json({ error: "راجع المنتجات والفريق واسم المتجر وعنوان المهمة والموعد النهائي" });
  }
  const unique = [...new Set<number>(ids)].sort((a,b)=>a-b);
  const signature = JSON.stringify([unique, team_id, store_name.trim(), task_title.trim(), deadline, (notes ?? "").trim()]);
  try {
    await ensureTable();
    await query("CREATE TABLE IF NOT EXISTS product_hunting_task_batches (user_id INTEGER NOT NULL, request_id TEXT NOT NULL, signature TEXT NOT NULL, task_ids INTEGER[] NOT NULL DEFAULT '{}', PRIMARY KEY(user_id,request_id))");
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const user = req.session!;
      await client.query("INSERT INTO product_hunting_task_batches(user_id,request_id,signature) VALUES($1,$2,$3) ON CONFLICT DO NOTHING", [user.userId, request_id, signature]);
      const batch = (await client.query("SELECT signature,task_ids FROM product_hunting_task_batches WHERE user_id=$1 AND request_id=$2 FOR UPDATE",[user.userId,request_id])).rows[0];
      if (batch.signature !== signature) {
        await client.query("ROLLBACK");
        return res.status(409).json({error:"بيانات الطلب تغيرت. افتح نافذة إنشاء جديدة."});
      }
      if (batch.task_ids.length) {
        await client.query("COMMIT");
        return res.json({count:batch.task_ids.length,task_ids:batch.task_ids});
      }
      if (Date.parse(deadline) <= Date.now()) {
        await client.query("ROLLBACK");
        return res.status(400).json({error:"الموعد النهائي يجب أن يكون في المستقبل"});
      }
      const team = await client.query("SELECT id FROM buyer_teams WHERE id=$1 FOR KEY SHARE",[team_id]);
      if (!team.rowCount) {
        await client.query("ROLLBACK");
        return res.status(404).json({error:"الفريق غير موجود"});
      }
      const products = (await client.query("SELECT id,title,image_url,media FROM product_hunting_items WHERE id=ANY($1::int[]) AND archived_at IS NULL ORDER BY id FOR SHARE",[unique])).rows;
      if (products.length !== unique.length) {
        await client.query("ROLLBACK");
        return res.status(409).json({error:"بعض المنتجات لم تعد نشطة. حدّث الصفحة وأعد التحديد."});
      }
      const taskIds: number[] = [];
      for (const p of products) {
        const name = String(p.title || "").replace(/https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\/\S+/gi,"").trim() || "منتج #" + p.id;
        const taskNotes = ["المتجر: " + store_name.trim(), typeof notes === "string" ? notes.trim() : ""].filter(Boolean).join("\n\n");
        const task = (await client.query(
          "INSERT INTO tasks(title,product_name,deadline,notes,created_by_id,created_by_name,team_id) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id",
          [store_name.trim()+" — "+task_title.trim()+" — "+name,name,deadline,taskNotes,user.userId,user.username,team_id]
        )).rows[0];
        taskIds.push(task.id);
        const media: ProductMedia[] = Array.isArray(p.media) && p.media.length ? p.media : p.image_url ? [{type:"image",url:p.image_url}] : [];
        const seen = new Set<string>();
        for (const item of media) {
          if (!item || typeof item.url !== "string") continue;
          const url = item.url;
          let objectPath: string | null = null;
          if (/^\/api\/storage\/objects\/uploads\/[a-f0-9-]{36}$/i.test(url)) objectPath = url.replace("/api/storage","");
          else {
            const match = url.match(/^\/api\/telegram-product-bot\/media\/([^/?#]+)$/);
            if (match) objectPath = "/objects/telegram-product/" + decodeURIComponent(match[1]);
            else if (/^https?:\/\//i.test(url) && !/^https?:\/\/(?:www\.)?(?:t\.me|telegram\.me)\//i.test(url)) objectPath = url;
          }
          if (!objectPath || seen.has(objectPath)) continue;
          seen.add(objectPath);
          const video = item.type === "video";
          const mime = video ? "video/mp4" : ["image/png","image/webp","image/gif","image/jpeg","image/avif"].includes(item.mime_type ?? "") ? item.mime_type! : "image/jpeg";
          const ext = mime === "image/jpeg" ? "jpg" : mime.split("/")[1];
          await client.query("INSERT INTO task_media(task_id,original_name,file_path,mime_type,is_primary) VALUES($1,$2,$3,$4,$5)",
            [task.id,"product-hunting-"+p.id+"-"+seen.size+"."+ext,objectPath,mime,seen.size===1]);
        }
      }
      await client.query("UPDATE product_hunting_task_batches SET task_ids=$3 WHERE user_id=$1 AND request_id=$2",[user.userId,request_id,taskIds]);
      await client.query("COMMIT");
      return res.status(201).json({count:taskIds.length,task_ids:taskIds});
    } catch (error) {
      await client.query("ROLLBACK").catch(()=>{});
      throw error;
    } finally {
      client.release();
    }
  } catch (error) {
    console.error("product hunting bulk tasks error",error instanceof Error?error.name:"unknown");
    return res.status(500).json({error:"تعذر تأكيد إنشاء المهام. أعد المحاولة من نفس النافذة لتجنب التكرار."});
  }
});

router.patch("/product-hunting/:id", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "رقم المنتج غير صالح" });

    const updates: string[] = [];
    const params: unknown[] = [];
    const add = (column: string, value: unknown, cast = "") => {
      params.push(value);
      updates.push(`${column} = $${params.length}${cast}`);
    };

    if (typeof req.body?.status === "string") {
      if (!STATUSES.has(req.body.status)) return res.status(400).json({ error: "الحالة غير صالحة" });
      add("status", req.body.status);
    }
    if (typeof req.body?.is_favorite === "boolean") add("is_favorite", req.body.is_favorite);
    if (typeof req.body?.title === "string") add("title", req.body.title.trim() || null);
    if (typeof req.body?.description === "string") add("description", req.body.description.trim() || null);
    const removing = req.body?.remove_media_urls !== undefined;
    const removeUrls = removing ? req.body.remove_media_urls : [];
    if (removing && (req.body.media !== undefined || !Array.isArray(removeUrls) || removeUrls.length < 1 || removeUrls.length > 500 ||
        !removeUrls.every((url: unknown) => typeof url === "string" && url.length > 0 && url.length <= 8192))) {
      return res.status(400).json({error:"قائمة حذف الوسائط غير صالحة"});
    }
    if (!removing && typeof req.body?.image_url === "string") add("image_url", req.body.image_url.trim() || null);
    if (Array.isArray(req.body?.media)) add("media", JSON.stringify(req.body.media), "::jsonb");
    if (req.body?.append_media !== undefined || removing) {
      const incoming = req.body?.append_media ?? [];
      if (req.body.media !== undefined || !Array.isArray(incoming) || incoming.length > 20 ||
          (!removing && incoming.length < 1) ||
          !incoming.every((m: any) => m && ["image","video"].includes(m.type) && typeof m.url === "string" &&
            /^\/api\/storage\/objects\/uploads\/[a-f0-9-]{36}$/i.test(m.url) &&
            (m.type === "video" ? m.mime_type === "video/mp4" : ["image/jpeg","image/png","image/webp","image/gif","image/avif"].includes(m.mime_type)))) {
        return res.status(400).json({error:"ملفات الوسائط غير صالحة"});
      }
      const clean = Array.from(new Map(incoming.map((m: any) => [m.url, {type:m.type,url:m.url,mime_type:m.mime_type}])).values());
      params.push(JSON.stringify(clean));
      const p = "$" + params.length + "::jsonb";
      let base = "(CASE WHEN jsonb_array_length(COALESCE(media,'[]'::jsonb))=0 AND NULLIF(image_url,'') IS NOT NULL THEN jsonb_build_array(jsonb_build_object('type','image','url',image_url)) ELSE COALESCE(media,'[]'::jsonb) END)";
      let removed = "";
      if (removing) {
        params.push([...new Set<string>(removeUrls)]);
        removed = "$" + params.length + "::text[]";
        base = "COALESCE((SELECT jsonb_agg(e.value ORDER BY e.ord) FROM jsonb_array_elements("+base+") WITH ORDINALITY e(value,ord) WHERE NOT (COALESCE(e.value->>'url','')=ANY("+removed+"))), '[]'::jsonb)";
      }
      const nextMedia = "("+base+" || COALESCE((SELECT jsonb_agg(m.value ORDER BY m.ord) FROM jsonb_array_elements("+p+") WITH ORDINALITY m(value,ord) WHERE NOT EXISTS (SELECT 1 FROM jsonb_array_elements("+base+") e(value) WHERE e.value->>'url'=m.value->>'url')"+(removing?" AND NOT (m.value->>'url'=ANY("+removed+"))":"")+"), '[]'::jsonb))";
      updates.push("media = " + nextMedia);
      if (removing) {
        let candidate = "image_url";
        if (typeof req.body?.image_url === "string") {
          params.push(req.body.image_url.trim() || null);
          candidate = "$" + params.length + "::text";
        }
        updates.push("image_url = CASE WHEN NULLIF("+candidate+",'') IS NOT NULL AND NOT ("+candidate+"=ANY("+removed+")) AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(COALESCE(media,\'[]\'::jsonb)) old_media(value) WHERE old_media.value->>\'url\'=ANY("+removed+") AND old_media.value->>\'thumbnail_url\'="+candidate+") THEN "+candidate+" ELSE (SELECT m.value->>'url' FROM jsonb_array_elements("+nextMedia+") WITH ORDINALITY m(value,ord) WHERE m.value->>'type'='image' ORDER BY m.ord LIMIT 1) END");
      }
    }
    if (typeof req.body?.category === "string") add("category", req.body.category.trim() || null);
    if (typeof req.body?.notes === "string") add("notes", req.body.notes.trim() || null);
    if (typeof req.body?.supplier_url === "string") add("supplier_url", req.body.supplier_url.trim() || null);
    if (req.body?.target_price_egp === null || typeof req.body?.target_price_egp === "number") add("target_price_egp", req.body.target_price_egp);
    if (req.body?.cost_price === null || typeof req.body?.cost_price === "number") add("cost_price", req.body.cost_price);
    if (typeof req.body?.cost_currency === "string") add("cost_currency", req.body.cost_currency.trim().toUpperCase().slice(0, 10) || "CNY");
    if (!updates.length) return res.status(400).json({ error: "لا توجد تعديلات" });

    params.push(id);
    const rows = await query(`UPDATE product_hunting_items SET ${updates.join(", ")}, updated_at = NOW() WHERE id = $${params.length} RETURNING *`, params);
    if (!rows[0]) return res.status(404).json({ error: "المنتج غير موجود" });
    res.json({ item: rows[0] });
  } catch (error) {
    console.error("product-hunting update error", error);
    res.status(500).json({ error: "تعذر تحديث المنتج" });
  }
});

router.delete("/product-hunting/:id", async (req: Request, res: Response) => {
  try {
    await ensureTable();
    const id = Number(req.params.id);
    if (!Number.isFinite(id)) return res.status(400).json({ error: "رقم المنتج غير صالح" });
    await query(`DELETE FROM product_hunting_items WHERE id = $1`, [id]);
    res.json({ ok: true });
  } catch (error) {
    console.error("product-hunting delete error", error);
    res.status(500).json({ error: "تعذر حذف المنتج" });
  }
});

export default router;
