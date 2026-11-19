#!/usr/bin/env node
// Build-time prerender: fetches the live catalog from Convex's public
// GET /api/state endpoint (no auth, same one the browser already calls)
// and generates one static HTML page per product/category, so search
// engines and social-media unfurlers see real content without running
// the SPA's JS. Anything not generated here still renders client-side
// exactly as before -- this is purely additive.
'use strict';

const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const CATEGORY_SEO = require('../js/categoryContent.js');

const ROOT = path.join(__dirname, '..');
const DIST = path.join(ROOT, 'dist');
const CONVEX_SITE = 'https://shiny-bass-730.eu-west-1.convex.site';
const SITE_ORIGIN = 'https://www.hydrolux.bg';

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function copyRecursive(src, dest) {
  const stat = fs.statSync(src);
  if (stat.isDirectory()) {
    fs.mkdirSync(dest, { recursive: true });
    for (const entry of fs.readdirSync(src)) {
      copyRecursive(path.join(src, entry), path.join(dest, entry));
    }
  } else {
    fs.copyFileSync(src, dest);
  }
}

function assertFile(file, label) {
  if (!fs.existsSync(file) || fs.statSync(file).size === 0) {
    throw new Error(`Prerender aborted: ${label} is missing or empty (${file})`);
  }
}

function assertNonEmptyDir(dir, label) {
  if (!fs.existsSync(dir) || fs.readdirSync(dir).length === 0) {
    throw new Error(`Prerender aborted: ${label} is missing or empty after copy (${dir})`);
  }
}

function decompressField(field) {
  if (field && typeof field === 'object' && field.__compressed) {
    const json = zlib.gunzipSync(Buffer.from(field.data, 'base64')).toString('utf-8');
    return JSON.parse(json);
  }
  return field || [];
}

// Файловете (снимки, PDF) се сервират през домейна на сайта (/api/... е прокси
// към Convex във vercel.json), защото антивирусни програми блокират директните
// адреси към *.convex.site. Затова в готовия HTML не трябва да остава convex адрес.
const CONVEX_CLOUD = CONVEX_SITE.replace('.convex.site', '.convex.cloud');
function toSiteUrls(text) {
  if (typeof text !== 'string') return text;
  return text
    .split(`${CONVEX_SITE}/api/`).join(`${SITE_ORIGIN}/api/`)
    .split(`${CONVEX_CLOUD}/api/storage/`).join(`${SITE_ORIGIN}/api/storage/`);
}
function toSiteUrlsDeep(value) {
  return JSON.parse(toSiteUrls(JSON.stringify(value)));
}

function resolveImageUrl(img) {
  if (!img) return '';
  if (img.startsWith('http')) return toSiteUrls(img);
  if (img.startsWith('/api/')) return SITE_ORIGIN + img;
  return `${SITE_ORIGIN}/${img.replace(/^\//, '')}`;
}

async function fetchCatalogState() {
  const res = await fetch(`${CONVEX_SITE}/api/state`);
  if (!res.ok) {
    throw new Error(`Prerender aborted: GET /api/state returned ${res.status}`);
  }
  const { state } = await res.json();
  const products = toSiteUrlsDeep(decompressField(state.products));
  const categories = toSiteUrlsDeep(decompressField(state.categories));
  const deletedProductIds = Array.isArray(state.deletedProductIds) ? state.deletedProductIds : [];
  return { products, categories, deletedProductIds };
}

// ---- <head> meta/canonical/OG/JSON-LD patching --------------------------

function patchHead(html, { title, description, canonicalPath, ogImage, schemaObj, noindex }) {
  const canonicalUrl = canonicalPath ? `${SITE_ORIGIN}/${canonicalPath}` : `${SITE_ORIGIN}/`;
  let out = html;
  out = out.replace(/<title>[^<]*<\/title>/, () => `<title>${escapeHtml(title)}</title>`);
  out = out.replace(
    /(<meta name="description" id="meta-description" content=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(description)}${b}`
  );
  out = out.replace(
    /(<meta property="og:title" id="og-title" content=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(title)}${b}`
  );
  out = out.replace(
    /(<meta property="og:description" id="og-description" content=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(description)}${b}`
  );
  out = out.replace(
    /(<meta property="og:image" id="og-image" content=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(ogImage)}${b}`
  );
  out = out.replace(
    /(<meta property="og:url" id="og-url" content=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(canonicalUrl)}${b}`
  );
  out = out.replace(
    /(<link rel="canonical" id="canonical-link" href=")[^"]*(")/,
    (_, a, b) => `${a}${escapeHtml(canonicalUrl)}${b}`
  );
  if (noindex) {
    out = out.replace(
      /(<meta name="robots" id="robots-meta" content=")[^"]*(")/,
      (_, a, b) => `${a}noindex, nofollow${b}`
    );
  }
  if (schemaObj) {
    out = out.replace(
      /(<script type="application\/ld\+json" id="schema-jsonld">)[\s\S]*?(<\/script>)/,
      (_, a, b) => `${a}${JSON.stringify(schemaObj)}${b}`
    );
  }
  return out;
}

// Makes the given #<viewId> section visible (display:block via .active)
// and hides the default home view, so the raw HTML -- before any JS runs
// -- already shows the right content to crawlers/unfurlers.
function activateView(html, viewId) {
  let out = html.replace(
    'id="home-view" class="spa-view active"',
    'id="home-view" class="spa-view"'
  );
  const re = new RegExp(`id="${viewId}" class="spa-view([^"]*)"`);
  out = out.replace(re, (_, rest) => `id="${viewId}" class="spa-view active${rest}"`);
  return out;
}

// The browser builds this schema in App.getLocalBusinessSchema(); reuse the
// exact same object here so the raw HTML carries it without duplicating data.
function loadLocalBusinessSchema() {
  try {
    const src = fs.readFileSync(path.join(ROOT, 'js', 'app.js'), 'utf-8');
    const start = src.indexOf('getLocalBusinessSchema() {');
    const end = src.indexOf('\n  },', start);
    if (start < 0 || end < 0) return null;
    const body = src.slice(start + 'getLocalBusinessSchema() {'.length, end);
    return new Function(body)();
  } catch (e) {
    console.warn('Prerender: could not load LocalBusiness schema:', e.message);
    return null;
  }
}

// ---- Product page ---------------------------------------------------------

function buildProductSchema(product) {
  const prices = (product.variants || []).map(v => Number(v.priceEur)).filter(p => !isNaN(p));
  const schema = {
    '@context': 'https://schema.org',
    '@type': 'Product',
    name: product.name,
    image: (product.images || []).map(resolveImageUrl).filter(Boolean),
    description: product.description || '',
    sku: product.code || product.id
  };
  if (product.brand) {
    schema.brand = { '@type': 'Brand', name: product.brand };
  }
  if (prices.length > 0) {
    const minPrice = Math.min(...prices);
    const maxPrice = Math.max(...prices);
    const availability = product.inStock ? 'https://schema.org/InStock' : 'https://schema.org/OutOfStock';
    const unitCode = product.unit === 'м' ? 'MTR' : 'C62';
    if (prices.length > 1) {
      schema.offers = {
        '@type': 'AggregateOffer',
        priceCurrency: 'EUR',
        lowPrice: minPrice.toFixed(2),
        highPrice: maxPrice.toFixed(2),
        offerCount: product.variants.length,
        availability
      };
    } else {
      schema.offers = {
        '@type': 'Offer',
        price: minPrice.toFixed(2),
        priceCurrency: 'EUR',
        availability,
        priceSpecification: {
          '@type': 'UnitPriceSpecification',
          price: minPrice.toFixed(2),
          priceCurrency: 'EUR',
          referenceQuantity: { '@type': 'QuantitativeValue', value: '1', unitCode }
        }
      };
    }
  }
  return schema;
}

function buildProductBreadcrumbSchema(product, categories) {
  const catId = (product.categories && product.categories.length > 0) ? product.categories[0] : product.category;
  const cat = categories.find(c => c.id === catId);
  if (!cat) return null;

  const items = [
    { '@type': 'ListItem', position: 1, name: 'Начало', item: `${SITE_ORIGIN}/` },
    { '@type': 'ListItem', position: 2, name: 'Продукти', item: `${SITE_ORIGIN}/catalog` },
    { '@type': 'ListItem', position: 3, name: cat.name, item: `${SITE_ORIGIN}/catalog/${cat.id}` }
  ];

  const subId = (product.subcategories && product.subcategories.length > 0) ? product.subcategories[0] : product.subcategory;
  const sub = subId && cat.subcategories ? cat.subcategories.find(s => s.id === subId) : null;
  if (sub) {
    items.push({ '@type': 'ListItem', position: 4, name: sub.name, item: `${SITE_ORIGIN}/catalog/${cat.id}/${sub.id}` });
  }
  items.push({ '@type': 'ListItem', position: items.length + 1, name: product.name });

  return { '@context': 'https://schema.org', '@type': 'BreadcrumbList', itemListElement: items };
}

function buildProductHtml(baseHtml, product, categories) {
  const title = `${product.name} - ${product.brand || 'Хидролукс'} | Хидролукс Груп Монтана`;
  const plainDesc = (product.description || '').replace(/<[^>]+>/g, ' ').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').trim();
  const description = plainDesc.length > 155 ? `${plainDesc.slice(0, 152)}...` : plainDesc;
  const mainImage = resolveImageUrl((product.images || [])[0]) || `${SITE_ORIGIN}/assets/logo.webp`;

  const breadcrumbSchema = buildProductBreadcrumbSchema(product, categories);
  const schemaObj = breadcrumbSchema ? [buildProductSchema(product), breadcrumbSchema] : buildProductSchema(product);

  let html = patchHead(baseHtml, {
    title,
    description,
    canonicalPath: `product/${product.id}`,
    ogImage: mainImage,
    schemaObj
  });
  html = activateView(html, 'product-detail-view');

  html = html.replace(
    /<h2 id="prod-title">[^<]*<\/h2>/,
    () => `<h2 id="prod-title">${escapeHtml(product.name)}</h2>`
  );
  html = html.replace(
    /(<strong id="prod-sku">)[^<]*(<\/strong>)/,
    (_, a, b) => `${a}${escapeHtml(product.code || '')}${b}`
  );
  html = html.replace(
    /(<span class="text-accent font-bold text-uppercase" id="prod-brand">)[^<]*(<\/span>)/,
    (_, a, b) => `${a}${escapeHtml(product.brand || '')}${b}`
  );

  let descHtml = product.description || '';
  const isHtml = /<p|<div|<br|<li|<span/i.test(descHtml);
  if (!isHtml) {
    descHtml = escapeHtml(descHtml).replace(/\n\n/g, '<br><br>').replace(/\n/g, '<br>');
  }
  html = html.replace(
    /<div id="prod-desc-text" class="text-muted font-small">[\s\S]*?<\/div>/,
    () => `<div id="prod-desc-text" class="text-muted font-small">${descHtml}</div>`
  );
  html = html.replace(
    '<img src="" id="prod-main-image" width="500" height="500" alt="Product Image">',
    () => `<img src="${escapeHtml(mainImage)}" id="prod-main-image" width="500" height="500" alt="${escapeHtml(product.name)}">`
  );

  return html;
}

// A product that has been deleted from the catalog. Vercel serves this static
// site with no server-side logic, so a deleted id can't return a real HTTP
// 404 -- the closest available signal is a noindex page with a clear message,
// generated for every tombstoned id on each build so Google drops the old URL
// from its index instead of re-crawling stale price/SKU data forever.
function buildDeletedProductHtml(baseHtml, productId) {
  let html = patchHead(baseHtml, {
    title: 'Продуктът не е наличен | Хидролукс Груп',
    description: 'Този продукт вече не съществува в нашия каталог.',
    canonicalPath: `product/${productId}`,
    ogImage: `${SITE_ORIGIN}/assets/logo.webp`,
    schemaObj: null,
    noindex: true
  });
  html = activateView(html, 'product-detail-view');
  html = html.replace(
    'id="product-not-found" class="hidden"',
    'id="product-not-found"'
  );
  html = html.replace(
    'id="product-detail-content">',
    'id="product-detail-content" class="hidden">'
  );
  return html;
}

// ---- Category page ---------------------------------------------------------

function buildCategorySchema(category, products) {
  const items = products
    .filter(p => (p.categories || (p.category ? [p.category] : [])).includes(category.id))
    .slice(0, 50)
    .map((p, idx) => ({
      '@type': 'ListItem',
      position: idx + 1,
      url: `${SITE_ORIGIN}/product/${p.id}`,
      name: p.name
    }));
  return {
    '@context': 'https://schema.org',
    '@type': 'ItemList',
    name: category.name,
    itemListElement: items
  };
}

function buildBreadcrumbSchema(category) {
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      { '@type': 'ListItem', position: 1, name: 'Начало', item: `${SITE_ORIGIN}/` },
      { '@type': 'ListItem', position: 2, name: 'Продукти', item: `${SITE_ORIGIN}/catalog` },
      { '@type': 'ListItem', position: 3, name: category.name, item: `${SITE_ORIGIN}/catalog/${category.id}` }
    ]
  };
}

function buildCategoryHtml(baseHtml, category, products) {
  const seo = CATEGORY_SEO[category.id];
  const title = seo ? seo.title : `${category.name} | Маркучи, Хидравлика & Пневматика | Хидролукс Груп`;
  const description = seo ? seo.description : `Разгледайте ${category.name} от Хидролукс Груп - производство, доставка и техническа консултация в Монтана и цяла България.`;

  let html = patchHead(baseHtml, {
    title,
    description,
    canonicalPath: `catalog/${category.id}`,
    ogImage: `${SITE_ORIGIN}/assets/logo.webp`,
    schemaObj: [buildCategorySchema(category, products), buildBreadcrumbSchema(category)]
  });
  html = activateView(html, 'catalog-view');

  if (seo) {
    html = html.replace(
      /<div id="catalog-category-description" class="text-muted font-small" style="display: none;([^"]*)"><\/div>/,
      (_, styleRest) => `<div id="catalog-category-description" class="text-muted font-small" style="display: block;${styleRest}">${escapeHtml(seo.body)}</div>`
    );
  }

  return html;
}

// ---- robots.txt / sitemap.xml -----------------------------------------

function buildRobotsTxt() {
  return [
    'User-agent: *',
    'Allow: /',
    'Disallow: /admin',
    'Disallow: /checkout',
    'Disallow: /wishlist',
    '',
    `Sitemap: ${SITE_ORIGIN}/sitemap.xml`,
    ''
  ].join('\n');
}

function xmlEscape(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

function buildSitemapXml(products, categories) {
  const otherPaths = ['catalog', 'services', 'about', 'contacts', 'builder'];
  const urls = [
    `${SITE_ORIGIN}/`,
    ...otherPaths.map(p => `${SITE_ORIGIN}/${p}`),
    ...categories.filter(c => c && c.id).map(c => `${SITE_ORIGIN}/catalog/${c.id}`),
    ...products.filter(p => p && p.id).map(p => `${SITE_ORIGIN}/product/${p.id}`)
  ];
  const entries = urls.map(u => `  <url><loc>${xmlEscape(u)}</loc></url>`).join('\n');
  return `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n${entries}\n</urlset>\n`;
}

// ---- Main -------------------------------------------------------------

async function main() {
  console.log('Prerender: starting build...');

  if (fs.existsSync(DIST)) fs.rmSync(DIST, { recursive: true, force: true });
  fs.mkdirSync(DIST, { recursive: true });

  copyRecursive(path.join(ROOT, 'index.html'), path.join(DIST, 'index.html'));
  copyRecursive(path.join(ROOT, 'thank-you.html'), path.join(DIST, 'thank-you.html'));
  copyRecursive(path.join(ROOT, 'favicon.ico'), path.join(DIST, 'favicon.ico'));
  copyRecursive(path.join(ROOT, 'assets'), path.join(DIST, 'assets'));
  copyRecursive(path.join(ROOT, 'js'), path.join(DIST, 'js'));
  // Google Search Console site-ownership verification file (HTML-file
  // method). Must stay at the site root and must never be removed, or
  // Google will consider ownership unverified again.
  copyRecursive(path.join(ROOT, 'google514b382e51bf06d2.html'), path.join(DIST, 'google514b382e51bf06d2.html'));

  assertFile(path.join(DIST, 'index.html'), 'index.html');
  assertFile(path.join(DIST, 'thank-you.html'), 'thank-you.html');
  assertFile(path.join(DIST, 'google514b382e51bf06d2.html'), 'google514b382e51bf06d2.html');
  assertNonEmptyDir(path.join(DIST, 'assets'), 'assets/');
  assertNonEmptyDir(path.join(DIST, 'js'), 'js/');

  const baseHtml = fs.readFileSync(path.join(DIST, 'index.html'), 'utf-8');

  console.log('Prerender: fetching live catalog from Convex...');
  const { products, categories, deletedProductIds } = await fetchCatalogState();
  if (!products.length || !categories.length) {
    throw new Error(
      `Prerender aborted: fetched ${products.length} products / ${categories.length} categories -- refusing to build with empty catalog data.`
    );
  }
  console.log(`Prerender: got ${products.length} products, ${categories.length} categories.`);

  let productCount = 0;
  const liveIds = new Set();
  for (const product of products) {
    if (!product || !product.id) continue;
    liveIds.add(product.id);
    const html = buildProductHtml(baseHtml, product, categories);
    const outDir = path.join(DIST, 'product', product.id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
    productCount++;
  }
  console.log(`Prerender: generated ${productCount} product pages.`);
  if (productCount === 0) {
    throw new Error('Prerender aborted: generated 0 product pages.');
  }

  // Static info pages: same title/description as App.route() sets in JS,
  // but present in the raw HTML so the canonical is correct before any JS runs.
  const localBusinessSchema = loadLocalBusinessSchema();
  const staticPages = [
    {
      path: 'services', view: 'services-view', schema: true,
      title: 'Сервиз, услуги и техническа консултация в Монтана | Хидролукс Груп',
      description: 'Професионално запресоване на маркучи, ремонт на хидравлични цилиндри и пневматични системи в нашия специализиран сервиз в град Монтана на ул. Индустриална 32г.'
    },
    {
      path: 'about', view: 'about-view',
      title: 'За нас | Хидролукс Груп - Лидер в Хидравликата & Пневматиката',
      description: 'Научете повече за историята, мисията и екипа от професионалисти на Хидролукс Груп. Работим с водещи световни марки от 2019 г.'
    },
    {
      path: 'contacts', view: 'contacts-view', schema: true,
      title: 'Контакти | Свържете се с нас | Хидролукс Груп Монтана',
      description: 'Свържете се с екипа на Хидролукс Груп в Монтана. Телефон: 0892 484 337, имейл: info@hydrolux.bg, адрес: ул. Индустриална 32Г.'
    },
    {
      path: 'builder', view: 'builder-view',
      title: 'Интерактивен конфигуратор на маркучи | Хидролукс Груп',
      description: 'Конфигурирайте и поръчайте маркучи за високо налягане по индивидуален размер. Лесен избор на накрайници и спирали с изчисляване на цена в реално време.'
    }
  ];
  for (const page of staticPages) {
    let html = patchHead(baseHtml, {
      title: page.title,
      description: page.description,
      canonicalPath: page.path,
      ogImage: `${SITE_ORIGIN}/assets/logo.webp`,
      schemaObj: page.schema ? localBusinessSchema : null,
      noindex: false
    });
    html = activateView(html, page.view);
    const outDir = path.join(DIST, page.path);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
  }
  console.log(`Prerender: generated ${staticPages.length} static info pages.`);

  // Every previously-deleted product id gets a noindex "not available" page
  // instead of falling through to the raw SPA shell (which used to show the
  // first product's leftover placeholder data under someone else's URL).
  let deletedCount = 0;
  for (const productId of deletedProductIds) {
    if (!productId || liveIds.has(productId)) continue;
    const html = buildDeletedProductHtml(baseHtml, String(productId));
    const outDir = path.join(DIST, 'product', String(productId));
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
    deletedCount++;
  }
  console.log(`Prerender: generated ${deletedCount} "no longer available" pages for deleted products.`);

  let categoryCount = 0;
  for (const category of categories) {
    if (!category || !category.id) continue;
    const html = buildCategoryHtml(baseHtml, category, products);
    const outDir = path.join(DIST, 'catalog', category.id);
    fs.mkdirSync(outDir, { recursive: true });
    fs.writeFileSync(path.join(outDir, 'index.html'), html);
    categoryCount++;
  }
  console.log(`Prerender: generated ${categoryCount} category pages.`);
  if (categoryCount === 0) {
    throw new Error('Prerender aborted: generated 0 category pages.');
  }

  if (localBusinessSchema) {
    const homeHtml = patchHead(baseHtml, {
      title: 'Хидролукс Груп | Маркучи за високо налягане, Хидравлика и Пневматика Монтана',
      description: 'Хидролукс Груп град Монтана предлага производство и запресоване на маркучи за високо налягане, хидравлика, пневматика, фитинги и уплътнения. Професионален сервиз от 2019 г.',
      canonicalPath: '',
      ogImage: `${SITE_ORIGIN}/assets/logo.webp`,
      schemaObj: localBusinessSchema,
      noindex: false
    });
    fs.writeFileSync(path.join(DIST, 'index.html'), homeHtml);
  }

  fs.writeFileSync(path.join(DIST, 'robots.txt'), buildRobotsTxt());
  fs.writeFileSync(path.join(DIST, 'sitemap.xml'), buildSitemapXml(products, categories));
  console.log('Prerender: wrote robots.txt and sitemap.xml.');

  console.log('Prerender: build complete.');
}

main().catch(err => {
  console.error(err);
  process.exit(1);
});
