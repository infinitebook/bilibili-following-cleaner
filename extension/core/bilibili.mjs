import { BiliError, classifyApiResponse } from "./risk.mjs";
import { isWbiKeyStale, signWbiQuery } from "./wbi.mjs";

export const SOURCE_PATTERNS = [
  "https://space.bilibili.com/*",
  "https://www.bilibili.com/*"
];

const CONNECTION_FAILURES = new Set(["tab", "sleeping", "permission"]);
const DYNAMIC_FEATURES = "itemOpusStyle,listOnlyfans,opusBigCover,onlyfansVote,forwardListHidden,decorationCard,commentsNewVersion,onlyfansAssetsV2,ugcDelete,onlyfansQaCard";

export function normalizeMid(value) {
  if (typeof value === "number" && Number.isSafeInteger(value) && value > 0) {
    return String(value);
  }
  return typeof value === "string" && /^[1-9]\d{0,19}$/.test(value) ? value : null;
}

function isSourceUrl(url) {
  return typeof url === "string" && SOURCE_PATTERNS.some(p => url.startsWith(p.slice(0, -1)));
}

function sleepingTabError() {
  return new BiliError("浏览器已休眠 B 站标签页。请切到 B 站网页激活加载，再回来点击「检查登录」。", {
    kind: "sleeping"
  });
}

function deniedTabError() {
  return new BiliError("浏览器未授予 B 站站点访问权限，请在扩展管理页开启网站权限。", {
    kind: "permission"
  });
}

/**
 * Serialized by chrome.scripting.executeScript into the Bilibili tab's isolated world.
 * Must stay completely self-contained (no outer module closures) and never leak cookie values.
 */
async function requestInPage(operation, payload) {
  if (!["https://www.bilibili.com", "https://space.bilibili.com"].includes(location.origin)) {
    return { problem: "tab" };
  }

  const getCookie = name => {
    const prefix = `${name}=`;
    const entry = document.cookie.split(/;\s*/).find(item => item.startsWith(prefix));
    return entry ? entry.slice(prefix.length) : "";
  };

  const dedeUserId = getCookie("DedeUserID");
  if (payload.owner && dedeUserId && dedeUserId !== payload.owner) {
    return { problem: "account" };
  }

  const url = new URL("https://api.bilibili.com/");
  const options = {
    credentials: "include",
    headers: { Accept: "application/json, text/plain, */*" },
    redirect: "error",
    cache: "no-store",
    signal: AbortSignal.timeout(18_000)
  };

  let query = null;
  switch (operation) {
    case "nav":
      url.pathname = "/x/web-interface/nav";
      break;
    case "tags":
      url.pathname = "/x/relation/tags";
      query = { web_location: "333.1387" };
      break;
    case "follows":
      url.pathname = "/x/relation/followings";
      query = {
        vmid: payload.owner,
        pn: payload.page,
        ps: 50,
        order: "desc",
        gaia_source: "main_web",
        web_location: "333.1387"
      };
      break;
    case "tagFollows":
      url.pathname = "/x/relation/tag";
      query = {
        mid: payload.owner,
        tagid: payload.tagId,
        pn: payload.page,
        ps: 50,
        order: "desc",
        web_location: "333.1387"
      };
      break;
    case "portal":
      url.pathname = "/x/polymer/web-dynamic/v1/portal";
      query = { up_list_more: "1" };
      break;
    case "feedAll":
      url.pathname = "/x/polymer/web-dynamic/v1/feed/all";
      query = payload.query;
      break;
    case "videos":
      url.pathname = "/x/series/recArchivesByKeywords";
      query = {
        mid: payload.mid,
        keywords: "",
        orderby: "pubdate",
        pn: 1,
        ps: 5
      };
      break;
    case "spaceDynamic":
      url.pathname = "/x/polymer/web-dynamic/v1/feed/space";
      query = payload.query;
      break;
    case "relation":
      url.pathname = "/x/relation";
      query = { fid: payload.mid, web_location: "333.1387" };
      break;
    case "unfollow":
    case "refollow": {
      if (!dedeUserId || dedeUserId !== payload.owner) return { problem: "account" };
      const csrf = getCookie("bili_jct");
      if (!/^[a-f\d]{32}$/i.test(csrf)) return { problem: "login" };
      const numericId = Number(payload.mid);
      url.pathname = "/x/relation/modify";
      query = { statistics: JSON.stringify({ appId: 100, platform: 5 }) };
      options.method = "POST";
      options.body = new URLSearchParams({
        fid: payload.mid,
        act: operation === "unfollow" ? "2" : "1",
        re_src: "11",
        gaia_source: "web_main",
        spmid: "333.1387.0.0",
        extend_content: JSON.stringify({
          entity: "user",
          entity_id: Number.isSafeInteger(numericId) ? numericId : payload.mid
        }),
        csrf
      });
      break;
    }
    default:
      return { problem: "request" };
  }

  if (query) {
    url.search = new URLSearchParams(query);
  }

  try {
    const response = await fetch(url, options);
    const retryAfter = response.headers.get("Retry-After");
    if (!response.ok) {
      return { status: response.status, retryAfter };
    }
    const body = await response.json();
    const result = {
      status: response.status,
      code: body.code,
      message: body.message,
      retryAfter
    };
    if (body.data?.v_voucher) {
      return { ...result, problem: "hard_risk", vVoucher: body.data.v_voucher };
    }

    const data = body.data;
    const mapFollowItem = item => ({
      mid: item?.mid,
      uname: item?.uname ?? "",
      face: item?.face ?? "",
      sign: typeof item?.sign === "string" ? item.sign.slice(0, 120) : "",
      attribute: item?.attribute,
      special: item?.special === 1 ? 1 : 0,
      tag: Array.isArray(item?.tag) ? item.tag.filter(Number.isInteger) : [],
      mtime: Number.isFinite(Number(item?.mtime)) ? Number(item.mtime) : 0
    });

    if (operation === "nav") {
      result.data = {
        isLogin: data?.isLogin,
        mid: data?.mid,
        uname: data?.uname,
        face: data?.face,
        wbiImg: data?.wbi_img
      };
    } else if (operation === "tags") {
      result.data = Array.isArray(data)
        ? data.map(item => ({
            tagId: item?.tagid,
            name: typeof item?.name === "string" ? item.name.slice(0, 60) : "",
            count: Number(item?.count) || 0
          }))
        : [];
    } else if (operation === "follows") {
      result.data = {
        total: data?.total,
        list: Array.isArray(data?.list) ? data.list.map(mapFollowItem) : []
      };
    } else if (operation === "tagFollows") {
      result.data = {
        list: Array.isArray(data) ? data.map(mapFollowItem) : []
      };
    } else if (operation === "portal") {
      result.data = {
        upList: Array.isArray(data?.up_list)
          ? data.up_list.map(item => ({
              mid: item?.mid,
              hasUpdate: Boolean(item?.has_update)
            }))
          : [],
        liveUsers: Array.isArray(data?.live_users?.items)
          ? data.live_users.items.map(item => ({ mid: item?.mid }))
          : []
      };
    } else if (operation === "feedAll") {
      result.data = {
        hasMore: Boolean(data?.has_more),
        offset: typeof data?.offset === "string" ? data.offset : "",
        items: Array.isArray(data?.items)
          ? data.items.map(item => ({
              type: item?.type,
              mid: item?.modules?.module_author?.mid,
              published: item?.modules?.module_author?.pub_ts,
              visible: item?.visible
            }))
          : []
      };
    } else if (operation === "videos") {
      result.data = {
        total: data?.page?.total,
        archives: Array.isArray(data?.archives)
          ? data.archives.map(item => ({
              published: item?.pubdate,
              title: typeof item?.title === "string" ? item.title.slice(0, 80) : ""
            }))
          : []
      };
    } else if (operation === "spaceDynamic") {
      result.data = {
        hasMore: data?.has_more,
        offset: typeof data?.offset === "string" ? data.offset : "",
        items: Array.isArray(data?.items)
          ? data.items.map(item => ({
              type: item?.type,
              mid: item?.modules?.module_author?.mid,
              published: item?.modules?.module_author?.pub_ts,
              visible: item?.visible,
              pinned:
                item?.is_top === true ||
                item?.is_top === 1 ||
                /置顶|置頂|pinned/i.test(item?.modules?.module_tag?.text ?? "") ||
                /top|pin/i.test(item?.modules?.module_tag?.tag_type ?? "")
            }))
          : []
      };
    } else if (operation === "relation") {
      result.data = {
        attribute: data?.attribute,
        special: data?.special === 1 ? 1 : 0,
        tag: Array.isArray(data?.tag) ? data.tag : []
      };
    }

    return result;
  } catch {
    return { problem: "network" };
  }
}

export async function connectToBili(signal) {
  const [currentTab, matches] = await Promise.all([
    chrome.tabs.getCurrent(),
    chrome.tabs.query({ url: SOURCE_PATTERNS })
  ]);
  signal?.throwIfAborted();

  const tabs = matches.filter(
    tab =>
      Number.isInteger(tab.id) &&
      tab.id >= 0 &&
      isSourceUrl(tab.url) &&
      (!tab.pendingUrl || isSourceUrl(tab.pendingUrl))
  );

  if (!tabs.length) {
    const hasPerm = await chrome.permissions.contains({ origins: SOURCE_PATTERNS });
    if (!hasPerm) throw deniedTabError();
    throw new BiliError("请先在当前浏览器中打开并登录 B 站网页版（www.bilibili.com），再回来点击「检查登录」。", {
      kind: "tab"
    });
  }

  const awakeTabs = tabs.filter(tab => !tab.discarded && !tab.frozen);
  if (!awakeTabs.length) throw sleepingTabError();

  awakeTabs.sort(
    (a, b) =>
      Number(b.status === "complete") - Number(a.status === "complete") ||
      Number(b.windowId === currentTab?.windowId) - Number(a.windowId === currentTab?.windowId) ||
      Number(Boolean(b.active)) - Number(Boolean(a.active)) ||
      (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0)
  );

  let firstFailure = null;
  for (const tab of awakeTabs) {
    signal?.throwIfAborted();
    const api = new BiliClient(tab.id);
    try {
      const account = await api.identify(signal);
      return { api, account, tabId: tab.id };
    } catch (error) {
      if (!CONNECTION_FAILURES.has(error.kind)) throw error;
      firstFailure ??= error;
    }
  }
  throw firstFailure;
}

export class BiliClient {
  constructor(tabId) {
    this.tabId = tabId;
    this.owner = null;
    this.wbiImg = null;
    this.wbiFetchedAt = 0;
  }

  async invoke(operation, payload = {}, signal) {
    signal?.throwIfAborted();
    let results;
    try {
      results = await chrome.scripting.executeScript({
        target: { tabId: this.tabId },
        func: requestInPage,
        args: [operation, { ...payload, owner: this.owner }]
      });
    } catch (error) {
      signal?.throwIfAborted();
      const tab = await chrome.tabs.get(this.tabId).catch(() => null);
      if (tab?.discarded || tab?.frozen) throw sleepingTabError();
      if (/must request permission|host permission|site access|blocked/i.test(error?.message ?? "")) {
        throw deniedTabError();
      }
      if (!tab || !isSourceUrl(tab.url)) {
        throw new BiliError("之前连接的 B 站标签页已关闭或跳转，请重新打开 B 站网页后再继续。", {
          kind: "tab"
        });
      }
      throw new BiliError("暂时无法连接该 B 站标签页，请刷新 B 站页面后重试。", { kind: "tab" });
    }
    return classifyApiResponse(results[0]?.result, operation);
  }

  async ensureWbi(signal) {
    if (!this.wbiImg || isWbiKeyStale(this.wbiFetchedAt)) {
      await this.identify(signal);
    }
    return this.wbiImg;
  }

  async identify(signal) {
    const data = await this.invoke("nav", {}, signal);
    const uid = normalizeMid(data?.mid);
    if (data?.isLogin !== true || !uid) {
      throw new BiliError("请先在 B 站网页登录账号。", { kind: "account" });
    }
    this.owner = uid;
    this.wbiImg = data.wbiImg ?? null;
    this.wbiFetchedAt = Date.now();
    return {
      uid,
      name: typeof data.uname === "string" && data.uname.trim() ? data.uname.trim().slice(0, 80) : `UID ${uid}`,
      face: data.face ?? ""
    };
  }

  async getTags(signal) {
    return this.invoke("tags", {}, signal);
  }

  async getFollows(page, signal) {
    return this.invoke("follows", { page }, signal);
  }

  async getTagFollows(tagId, page, signal) {
    return this.invoke("tagFollows", { tagId, page }, signal);
  }

  async getPortal(signal) {
    return this.invoke("portal", {}, signal);
  }

  async getFeedAll(offset, page, signal) {
    const wbiImg = await this.ensureWbi(signal);
    const baseParams = {
      timezone_offset: String(new Date().getTimezoneOffset()),
      type: "all",
      platform: "web",
      page: String(page),
      features: DYNAMIC_FEATURES,
      web_location: "333.1365"
    };
    if (offset) baseParams.offset = offset;
    const query = signWbiQuery(baseParams, wbiImg);
    return this.invoke("feedAll", { query }, signal);
  }

  async getVideos(mid, signal) {
    return this.invoke("videos", { mid }, signal);
  }

  async getSpaceDynamics(mid, offset, signal) {
    const wbiImg = await this.ensureWbi(signal);
    const query = signWbiQuery(
      {
        host_mid: mid,
        offset: offset ?? "",
        timezone_offset: String(new Date().getTimezoneOffset()),
        platform: "web",
        features: "itemOpusStyle",
        web_location: "333.1387"
      },
      wbiImg
    );
    return this.invoke("spaceDynamic", { query }, signal);
  }

  async getRelation(mid, signal) {
    return this.invoke("relation", { mid }, signal);
  }

  async unfollow(mid, signal) {
    return this.invoke("unfollow", { mid }, signal);
  }

  async refollow(mid, signal) {
    return this.invoke("refollow", { mid }, signal);
  }
}
