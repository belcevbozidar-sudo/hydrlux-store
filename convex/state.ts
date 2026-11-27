import { internalQuery, internalMutation } from "./_generated/server";
import { v } from "convex/values";

// How many automatic snapshots to keep. Each one carries the full (compressed)
// products + categories blob -- currently several hundred KB apiece -- so this
// must stay small enough that reading MAX_BACKUPS+1 of them in one function
// call comfortably clears Convex's 16MB-per-execution read limit even as the
// catalog grows. 15 was chosen with that headroom in mind; raising it without
// moving the payload out of this table risks the exact "Too many bytes read"
// failure this comment replaces.
const MAX_BACKUPS = 15;

// Bumps the tiny catalog-version document. Called on every write to `state`,
// so visitors can cache the full catalog per version and only re-download it
// after an actual change.
async function bumpStateVersion(ctx: any, version: number) {
  const meta = await ctx.db.query("stateMeta").first();
  if (meta) await ctx.db.patch(meta._id, { version });
  else await ctx.db.insert("stateMeta", { version });
}

// Copies the CURRENT state document into stateBackups before it gets
// overwritten, then trims snapshots beyond MAX_BACKUPS. Called right before
// every save and every restore, so there is always a snapshot of "what it
// looked like a moment ago" — and a trail of when each change happened.
//
// Cost note: each snapshot is ~600 KB. Trimming used to read the newest
// MAX_BACKUPS+1 *whole* snapshots (~10 MB) on every single save, which was by
// far the biggest line on the Convex bill. It now reads only the small
// stateBackupIndex rows and fetches nothing heavier than what it deletes.
async function backupCurrentState(ctx: any, existing: any) {
  if (!existing) return;

  const createdAt = Date.now();
  const backupId = await ctx.db.insert("stateBackups", {
    products: existing.products,
    categories: existing.categories,
    builderOptions: existing.builderOptions,
    tableTemplates: existing.tableTemplates,
    productsUpdatedAt: existing.productsUpdatedAt,
    categoriesUpdatedAt: existing.categoriesUpdatedAt,
    createdAt,
  });
  await ctx.db.insert("stateBackupIndex", {
    backupId,
    createdAt,
    productsUpdatedAt: existing.productsUpdatedAt,
    categoriesUpdatedAt: existing.categoriesUpdatedAt,
    productCount: Array.isArray(existing.products) ? existing.products.length : null,
  });

  const recent = await ctx.db
    .query("stateBackupIndex")
    .withIndex("by_createdAt")
    .order("desc")
    .take(MAX_BACKUPS + 5);
  for (const row of recent.slice(MAX_BACKUPS)) {
    await ctx.db.delete(row.backupId);
    await ctx.db.delete(row._id);
  }
}

// One-off migration: index snapshots created before stateBackupIndex existed.
// Idempotent; reads each old snapshot once.
export const backfillBackupIndex = internalMutation({
  args: {},
  handler: async (ctx) => {
    const backups = await ctx.db.query("stateBackups").withIndex("by_createdAt").order("desc").take(MAX_BACKUPS + 5);
    let added = 0;
    for (const b of backups) {
      const has = await ctx.db
        .query("stateBackupIndex")
        .withIndex("by_backupId", (q: any) => q.eq("backupId", b._id))
        .first();
      if (has) continue;
      await ctx.db.insert("stateBackupIndex", {
        backupId: b._id,
        createdAt: b.createdAt,
        productsUpdatedAt: b.productsUpdatedAt,
        categoriesUpdatedAt: b.categoriesUpdatedAt,
        productCount: Array.isArray(b.products) ? b.products.length : null,
      });
      added++;
    }
    const state = await ctx.db.query("state").first();
    const meta = await ctx.db.query("stateMeta").first();
    if (state && !meta) {
      await ctx.db.insert("stateMeta", {
        version: Math.max(state.productsUpdatedAt || 0, state.categoriesUpdatedAt || 0) || Date.now(),
      });
    }
    return { ok: true, scanned: backups.length, added };
  },
});

// Tiny read: the current catalog version (no catalog payload).
export const getStateVersion = internalQuery({
  args: {},
  handler: async (ctx) => {
    const meta = await ctx.db.query("stateMeta").first();
    return { version: meta ? meta.version : null };
  },
});

// Get the single state document
export const getState = internalQuery({
  args: {},
  handler: async (ctx) => {
    const stateDoc = await ctx.db.query("state").first();
    const meta = await ctx.db.query("stateMeta").first();
    const version = meta ? meta.version : null;
    if (!stateDoc) {
      return { state: {}, version };
    }
    return { state: stateDoc, version };
  },
});

// Save or overwrite the entire state
export const saveState = internalMutation({
  args: {
    products: v.any(),
    categories: v.any(),
    builderOptions: v.any(),
    tableTemplates: v.any(),
    deletedProductIds: v.optional(v.array(v.string())),
    deletedCategoryIds: v.optional(v.array(v.string())),
    lastProductsUpdatedAt: v.optional(v.number()),
    lastCategoriesUpdatedAt: v.optional(v.number()),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("state").first();
    const now = Date.now();

    // Optimistic-concurrency check: the caller sends the productsUpdatedAt /
    // categoriesUpdatedAt it last read. If the stored value has moved on
    // since then, someone else (another tab, another device) saved in the
    // meantime — silently overwriting their work here is exactly the bug
    // that made edits appear to "revert on their own". Refuse instead.
    if (existing) {
      const productsConflict =
        args.lastProductsUpdatedAt !== undefined &&
        existing.productsUpdatedAt !== undefined &&
        existing.productsUpdatedAt !== args.lastProductsUpdatedAt;
      const categoriesConflict =
        args.lastCategoriesUpdatedAt !== undefined &&
        existing.categoriesUpdatedAt !== undefined &&
        existing.categoriesUpdatedAt !== args.lastCategoriesUpdatedAt;

      if (productsConflict || categoriesConflict) {
        return {
          ok: false,
          error: "conflict",
          message:
            "Друго устройство или отворен раздел на панела е записал промени междувременно. " +
            "За да не изтриете тези промени, презаредете страницата и приложете отново вашата редакция.",
        };
      }
    }

    await backupCurrentState(ctx, existing);

    const stateObj = {
      products: args.products,
      categories: args.categories,
      builderOptions: args.builderOptions,
      tableTemplates: args.tableTemplates,
      deletedProductIds: args.deletedProductIds || [],
      deletedCategoryIds: args.deletedCategoryIds || [],
      productsUpdatedAt: now,
      categoriesUpdatedAt: now,
    };

    if (existing) {
      await ctx.db.patch(existing._id, stateObj);
    } else {
      await ctx.db.insert("state", stateObj);
    }
    await bumpStateVersion(ctx, now);

    return { ok: true, updatedAt: now };
  },
});

// Update a single key in the state (e.g. products or categories)
export const saveStateValue = internalMutation({
  args: {
    key: v.string(),
    value: v.any(),
  },
  handler: async (ctx, args) => {
    const existing = await ctx.db.query("state").first();
    const now = Date.now();

    if (!existing) {
      // Create empty state if it doesn't exist
      const stateObj: any = {
        products: [],
        categories: [],
        builderOptions: {},
        tableTemplates: [],
        deletedProductIds: [],
        deletedCategoryIds: [],
        productsUpdatedAt: now,
        categoriesUpdatedAt: now,
      };
      stateObj[args.key] = args.value;
      await ctx.db.insert("state", stateObj);
      await bumpStateVersion(ctx, now);
      return { ok: true, updatedAt: now };
    }

    if (args.key === "products" || args.key === "categories") {
      await backupCurrentState(ctx, existing);
    }

    const patchObj: any = {};
    patchObj[args.key] = args.value;
    if (args.key === "products") {
      patchObj.productsUpdatedAt = now;
    } else if (args.key === "categories") {
      patchObj.categoriesUpdatedAt = now;
    }

    await ctx.db.patch(existing._id, patchObj);
    await bumpStateVersion(ctx, now);
    return { ok: true, updatedAt: now };
  },
});

// Lightweight list of available backups (no product/category payloads) for
// the admin panel's "Резервни копия" screen.
export const listBackups = internalQuery({
  args: {},
  handler: async (ctx) => {
    const rows = await ctx.db.query("stateBackupIndex").withIndex("by_createdAt").order("desc").take(MAX_BACKUPS);
    return {
      backups: rows.map((r) => ({
        id: r.backupId,
        createdAt: r.createdAt,
        productsUpdatedAt: r.productsUpdatedAt,
        categoriesUpdatedAt: r.categoriesUpdatedAt,
        productCount: r.productCount,
      })),
    };
  },
});

// Restores a previous snapshot as the live state. The state that was live
// right before the restore is itself backed up first, so a restore can
// always be undone the same way.
export const restoreBackup = internalMutation({
  args: {
    backupId: v.id("stateBackups"),
  },
  handler: async (ctx, args) => {
    const backup = await ctx.db.get(args.backupId);
    if (!backup) {
      return { ok: false, error: "not_found", message: "Това резервно копие вече не съществува." };
    }

    const existing = await ctx.db.query("state").first();
    const now = Date.now();

    await backupCurrentState(ctx, existing);

    const stateObj = {
      products: backup.products,
      categories: backup.categories,
      builderOptions: backup.builderOptions,
      tableTemplates: backup.tableTemplates,
      deletedProductIds: existing?.deletedProductIds || [],
      deletedCategoryIds: existing?.deletedCategoryIds || [],
      productsUpdatedAt: now,
      categoriesUpdatedAt: now,
    };

    if (existing) {
      await ctx.db.patch(existing._id, stateObj);
    } else {
      await ctx.db.insert("state", stateObj);
    }
    await bumpStateVersion(ctx, now);

    return { ok: true, updatedAt: now };
  },
});
