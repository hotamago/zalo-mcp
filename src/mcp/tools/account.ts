/**
 * zalo_account: this account's own profile, privacy settings, devices and avatars.
 * zalo_business: quick messages, auto replies, product catalogs and bank accounts.
 */

import { AutoReplyScope } from "zca-js";
import { z } from "zod";
import { clean, idList } from "./kit.ts";

import type { ActionToolSpec } from "./action-tool.ts";

/** Privacy / behaviour settings accepted by updateSettings (Zalo's UpdateSettingsType). */
export const SETTING_KEYS = [
    "view_birthday",
    "show_online_status",
    "display_seen_status",
    "receive_message",
    "accept_stranger_call",
    "add_friend_via_phone",
    "add_friend_via_qr",
    "add_friend_via_group",
    "add_friend_via_contact",
    "display_on_recommend_friend",
    "archivedChatStatus",
    "quickMessageStatus",
] as const;

const accountParams: Record<string, z.ZodTypeAny> = {
    name: z.string().describe("update_profile: display name"),
    dob: z.string().describe("update_profile: birthday YYYY-MM-DD"),
    gender: z.enum(["male", "female"]).describe("update_profile: gender"),
    bio: z.string().describe("update_bio: status text"),
    imagePath: z.string().describe("change_avatar: absolute path of an image"),
    photoId: z.string().describe("reuse_avatar: id of an old avatar (from avatars)"),
    photoIds: z.array(z.string()).describe("delete_avatar: ids of old avatars"),
    setting: z.enum(SETTING_KEYS).describe("update_setting: which setting"),
    value: z
        .number()
        .int()
        .describe("update_setting: new value (read action=settings for the current ones; usually 0/1)"),
    active: z.boolean().describe("set_active_status: show as active"),
    language: z.enum(["VI", "EN"]).describe("set_language"),
    page: z.number().int().min(1).describe("avatars: page"),
    count: z.number().int().min(1).max(100).describe("avatars: page size"),
};

export const accountTool: ActionToolSpec = {
    name: "zalo_account",
    title: "This Zalo Account",
    intro: "This account: profile, privacy settings, logged-in devices, avatars; change profile, bio, avatar, settings, active status, language.",
    params: accountParams,
    actions: {
        me: {
            summary: "Own profile (id, name, phone, avatar...).",
            run: async (ctx) => {
                const r = await ctx.api().fetchAccountInfo();
                const p = r?.profile || r || {};
                return clean({
                    userId: p.userId,
                    name: p.displayName,
                    zaloName: p.zaloName,
                    username: p.username,
                    phone: p.phoneNumber,
                    gender: p.gender,
                    dob: p.sdob,
                    status: p.status,
                    avatar: p.avatar,
                });
            },
        },
        settings: { summary: "Privacy and behaviour settings.", run: (ctx) => ctx.api().getSettings() },
        devices: { summary: "Devices logged in to this account.", run: (ctx) => ctx.api().getListDevice() },
        avatars: { summary: "Old avatars.", run: (ctx, a) => ctx.api().getAvatarList(a.count ?? 50, a.page ?? 1) },
        update_profile: {
            summary: "Change display name, birthday and gender (all three are sent; read `me` first).",
            write: true,
            needs: ["name", "dob", "gender"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .updateProfile({ profile: { name: a.name, dob: a.dob, gender: a.gender === "female" ? 1 : 0 } }),
        },
        update_bio: {
            summary: "Change the status text.",
            write: true,
            needs: ["bio"],
            run: (ctx, a) => ctx.api().updateProfileBio(a.bio),
        },
        change_avatar: {
            summary: "Set a new avatar from an image file.",
            write: true,
            needs: ["imagePath"],
            run: (ctx, a) => ctx.api().changeAccountAvatar(a.imagePath),
        },
        reuse_avatar: {
            summary: "Use an old avatar again.",
            write: true,
            needs: ["photoId"],
            run: (ctx, a) => ctx.api().reuseAvatar(a.photoId),
        },
        delete_avatar: {
            summary: "Delete old avatars.",
            write: true,
            needs: ["photoIds"],
            run: (ctx, a) => ctx.api().deleteAvatar(idList(a.photoIds)),
        },
        update_setting: {
            summary: "Change one privacy/behaviour setting.",
            write: true,
            needs: ["setting", "value"],
            run: (ctx, a) => ctx.api().updateSettings(a.setting, a.value),
        },
        set_active_status: {
            summary: "Show or hide the active status.",
            write: true,
            needs: ["active"],
            run: (ctx, a) => ctx.api().updateActiveStatus(!!a.active),
        },
        set_language: {
            summary: "Change the account language.",
            write: true,
            needs: ["language"],
            run: (ctx, a) => ctx.api().updateLang(a.language),
        },
    },
};

/** Auto reply scopes (Zalo's AutoReplyScope). */
export const AUTO_REPLY_SCOPE: Readonly<Record<string, AutoReplyScope>> = Object.freeze({
    everyone: AutoReplyScope.Everyone,
    strangers: AutoReplyScope.Stranger,
    specific_friends: AutoReplyScope.SpecificFriends,
    friends_except: AutoReplyScope.FriendsExcept,
});

const businessParams: Record<string, z.ZodTypeAny> = {
    itemId: z.number().int().describe("Quick message / auto reply id"),
    itemIds: z.array(z.number().int()).describe("remove_quick_messages: ids"),
    keyword: z.string().describe("Quick message shortcut keyword (typed after /)"),
    text: z.string().describe("Quick message text / auto reply content"),
    mediaPath: z.string().describe("Quick message image (absolute path)"),
    enabled: z.boolean().describe("Auto reply on/off (default true)"),
    startTime: z.number().int().describe("Auto reply start, epoch ms (default now)"),
    endTime: z.number().int().describe("Auto reply end, epoch ms (default in 7 days)"),
    scope: z
        .enum(["everyone", "strangers", "specific_friends", "friends_except"])
        .describe("Auto reply: who gets it (default everyone)"),
    userIds: z.array(z.string()).describe("Auto reply: the friends for specific_friends / friends_except"),
    catalogId: z.string().describe("Catalog id"),
    catalogName: z.string().describe("Catalog name"),
    productId: z.string().describe("Product id"),
    productIds: z.array(z.string()).describe("delete_products: ids"),
    productName: z.string().describe("Product name"),
    price: z.string().describe("Product price as text, e.g. 85000"),
    description: z.string().describe("Product description"),
    photoPaths: z.array(z.string()).describe("Product photos (absolute paths)"),
    createTime: z.number().int().describe("update_product: the product's createTime (from products)"),
    enable: z.boolean().describe("register_catalog: turn the catalog feature on/off"),
    bankBin: z.number().int().describe("Bank BIN, e.g. 970436 (Vietcombank); list them with action=banks"),
    accountNumber: z.string().describe("Bank account number"),
    accountName: z.string().describe("Account holder name"),
    accountId: z.number().int().describe("Saved bank account id (from bank_accounts)"),
    isDefault: z.boolean().describe("delete_bank_account: whether it is the default one"),
    page: z.number().int().min(1).describe("Page"),
    limit: z.number().int().min(1).max(100).describe("Page size"),
};

export const businessTool: ActionToolSpec = {
    name: "zalo_business",
    title: "Zalo Quick Messages, Auto Replies, Catalogs and Bank Accounts",
    intro:
        "Selling and productivity features: quick messages (tin nhắn nhanh), auto replies (trả lời tự động), product " +
        "catalogs, saved bank accounts. Send a bank card or catalog into a chat with zalo_send.",
    params: businessParams,
    actions: {
        quick_messages: { summary: "Saved quick messages.", run: (ctx) => ctx.api().getQuickMessageList() },
        add_quick_message: {
            summary: "Save a quick message.",
            write: true,
            needs: ["keyword", "text"],
            run: (ctx, a) =>
                ctx.api().addQuickMessage(clean({ keyword: a.keyword, title: a.text, media: a.mediaPath })),
        },
        update_quick_message: {
            summary: "Edit a quick message.",
            write: true,
            needs: ["itemId", "keyword", "text"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .updateQuickMessage(clean({ keyword: a.keyword, title: a.text, media: a.mediaPath }), a.itemId),
        },
        remove_quick_messages: {
            summary: "Delete quick messages.",
            write: true,
            needs: ["itemId|itemIds"],
            run: (ctx, a) => ctx.api().removeQuickMessage(a.itemIds?.length ? a.itemIds : a.itemId),
        },
        auto_replies: { summary: "Auto replies.", run: (ctx) => ctx.api().getAutoReplyList() },
        create_auto_reply: {
            summary: "Create an auto reply for a time window and audience.",
            write: true,
            needs: ["text"],
            run: (ctx, a) =>
                ctx.api().createAutoReply(
                    clean({
                        content: a.text,
                        isEnable: a.enabled ?? true,
                        startTime: a.startTime ?? Date.now(),
                        endTime: a.endTime ?? Date.now() + 7 * 86_400_000,
                        scope: AUTO_REPLY_SCOPE[a.scope || "everyone"],
                        uids: a.userIds,
                    }),
                ),
        },
        update_auto_reply: {
            summary: "Change an auto reply (all fields are sent; read auto_replies first).",
            write: true,
            needs: ["itemId", "text"],
            run: (ctx, a) =>
                ctx.api().updateAutoReply(
                    clean({
                        id: a.itemId,
                        content: a.text,
                        isEnable: a.enabled ?? true,
                        startTime: a.startTime ?? Date.now(),
                        endTime: a.endTime ?? Date.now() + 7 * 86_400_000,
                        scope: AUTO_REPLY_SCOPE[a.scope || "everyone"],
                        uids: a.userIds,
                    }),
                ),
        },
        delete_auto_reply: {
            summary: "Delete an auto reply.",
            write: true,
            needs: ["itemId"],
            run: (ctx, a) => ctx.api().deleteAutoReply(a.itemId),
        },
        catalogs: {
            summary: "Product catalogs.",
            run: (ctx, a) => ctx.api().getCatalogList(clean({ page: a.page, limit: a.limit })),
        },
        products: {
            summary: "Products of a catalog.",
            needs: ["catalogId"],
            run: (ctx, a) =>
                ctx.api().getProductCatalogList(clean({ catalogId: a.catalogId, page: a.page, limit: a.limit })),
        },
        create_catalog: {
            summary: "Create a catalog.",
            write: true,
            needs: ["catalogName"],
            run: (ctx, a) => ctx.api().createCatalog(a.catalogName),
        },
        rename_catalog: {
            summary: "Rename a catalog.",
            write: true,
            needs: ["catalogId", "catalogName"],
            run: (ctx, a) => ctx.api().updateCatalog({ catalogId: a.catalogId, catalogName: a.catalogName }),
        },
        delete_catalog: {
            summary: "Delete a catalog.",
            write: true,
            needs: ["catalogId"],
            run: (ctx, a) => ctx.api().deleteCatalog(a.catalogId),
        },
        register_catalog: {
            summary: "Turn the catalog feature on or off.",
            write: true,
            needs: ["enable"],
            run: (ctx, a) => ctx.api().registerCatalog(!!a.enable),
        },
        create_product: {
            summary: "Add a product to a catalog.",
            write: true,
            needs: ["catalogId", "productName", "price"],
            run: (ctx, a) =>
                ctx.api().createProductCatalog(
                    clean({
                        catalogId: a.catalogId,
                        productName: a.productName,
                        price: a.price,
                        description: a.description || "",
                        files: a.photoPaths,
                    }),
                ),
        },
        update_product: {
            summary: "Edit a product (all fields are sent; read products first).",
            write: true,
            needs: ["catalogId", "productId", "productName", "price", "createTime"],
            run: (ctx, a) =>
                ctx.api().updateProductCatalog(
                    clean({
                        catalogId: a.catalogId,
                        productId: a.productId,
                        productName: a.productName,
                        price: a.price,
                        description: a.description || "",
                        createTime: a.createTime,
                        files: a.photoPaths,
                    }),
                ),
        },
        delete_products: {
            summary: "Delete products from a catalog.",
            write: true,
            needs: ["catalogId", "productId|productIds"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .deleteProductCatalog({ catalogId: a.catalogId, productIds: idList(a.productIds || a.productId) }),
        },
        banks: { summary: "Banks Zalo knows, with their BIN codes.", run: (ctx) => ctx.api().getListBank() },
        bank_accounts: {
            summary: "Saved bank accounts.",
            run: (ctx, a) => ctx.api().getListBankAccount(a.page ?? 1, a.limit ?? 20),
        },
        create_bank_account: {
            summary: "Save a bank account.",
            write: true,
            needs: ["bankBin", "accountNumber", "accountName"],
            run: (ctx, a) =>
                ctx
                    .api()
                    .createBankAccount({ binBank: a.bankBin, numAccBank: a.accountNumber, nameAccBank: a.accountName }),
        },
        update_bank_account: {
            summary: "Edit a saved bank account.",
            write: true,
            needs: ["accountId", "bankBin", "accountNumber", "accountName"],
            run: (ctx, a) =>
                ctx.api().updateBankAccount({
                    accountId: a.accountId,
                    binBank: a.bankBin,
                    numAccBank: a.accountNumber,
                    nameAccBank: a.accountName,
                }),
        },
        delete_bank_account: {
            summary: "Delete a saved bank account.",
            write: true,
            needs: ["accountId"],
            run: (ctx, a) => ctx.api().deleteBankAccount({ accountId: a.accountId, isDefault: !!a.isDefault }),
        },
    },
};
