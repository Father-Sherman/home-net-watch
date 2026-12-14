import { getDomain } from 'tldts';

export type AppCategory =
  | 'social' | 'video' | 'chat' | 'gaming' | 'music' | 'ai' | 'strangers';

interface AppDef { name: string; category: AppCategory; suffixes: string[] }

/** Well-known apps, so "tiktokcdn-us.com" shows up as "TikTok". */
export const APPS: AppDef[] = [
  { name: 'YouTube', category: 'video', suffixes: ['youtube.com', 'googlevideo.com', 'ytimg.com', 'youtu.be', 'youtube-nocookie.com', 'youtubei.googleapis.com', 'youtubekids.com'] },
  { name: 'TikTok', category: 'social', suffixes: ['tiktok.com', 'tiktokv.com', 'tiktokv.us', 'tiktokw.us', 'tiktokcdn.com', 'tiktokcdn-us.com', 'ttwstatic.com', 'byteoversea.com', 'ibytedtos.com', 'musical.ly'] },
  { name: 'Instagram', category: 'social', suffixes: ['instagram.com', 'cdninstagram.com'] },
  { name: 'Facebook', category: 'social', suffixes: ['facebook.com', 'fbcdn.net', 'facebook.net', 'fb.com', 'messenger.com'] },
  { name: 'Snapchat', category: 'social', suffixes: ['snapchat.com', 'snap.com', 'sc-cdn.net', 'sc-static.net', 'snapkit.com', 'snap-dev.net'] },
  { name: 'Reddit', category: 'social', suffixes: ['reddit.com', 'redd.it', 'redditmedia.com', 'redditstatic.com'] },
  { name: 'X (Twitter)', category: 'social', suffixes: ['x.com', 'twitter.com', 'twimg.com', 't.co'] },
  { name: 'Pinterest', category: 'social', suffixes: ['pinterest.com', 'pinimg.com'] },
  { name: 'Tumblr', category: 'social', suffixes: ['tumblr.com'] },
  { name: 'BeReal', category: 'social', suffixes: ['bereal.com', 'bere.al'] },
  { name: 'Yubo', category: 'social', suffixes: ['yubo.live'] },
  { name: 'Discord', category: 'chat', suffixes: ['discord.com', 'discordapp.com', 'discord.gg', 'discordapp.net', 'discord.media'] },
  { name: 'WhatsApp', category: 'chat', suffixes: ['whatsapp.com', 'whatsapp.net'] },
  { name: 'Telegram', category: 'chat', suffixes: ['telegram.org', 't.me'] },
  { name: 'Kik', category: 'chat', suffixes: ['kik.com'] },
  { name: 'Video chat with strangers', category: 'strangers', suffixes: ['omegle.com', 'ome.tv', 'chatroulette.com', 'monkey.app', 'azarlive.com', 'emeraldchat.com'] },
  { name: 'Twitch', category: 'video', suffixes: ['twitch.tv', 'ttvnw.net', 'jtvnw.net'] },
  { name: 'Netflix', category: 'video', suffixes: ['netflix.com', 'nflxvideo.net', 'nflximg.net', 'nflxso.net', 'nflxext.com'] },
  { name: 'Disney+', category: 'video', suffixes: ['disneyplus.com', 'disney-plus.net', 'bamgrid.com', 'dssott.com'] },
  { name: 'Hulu', category: 'video', suffixes: ['hulu.com', 'hulustream.com'] },
  { name: 'Spotify', category: 'music', suffixes: ['spotify.com', 'scdn.co', 'spotifycdn.com'] },
  { name: 'Roblox', category: 'gaming', suffixes: ['roblox.com', 'rbxcdn.com', 'rbx.com', 'robloxlabs.com'] },
  { name: 'Minecraft', category: 'gaming', suffixes: ['minecraft.net', 'mojang.com', 'minecraftservices.com'] },
  { name: 'Fortnite / Epic Games', category: 'gaming', suffixes: ['epicgames.com', 'epicgames.dev', 'fortnite.com', 'unrealengine.com'] },
  { name: 'Xbox', category: 'gaming', suffixes: ['xboxlive.com', 'xbox.com'] },
  { name: 'PlayStation', category: 'gaming', suffixes: ['playstation.com', 'playstation.net', 'sonyentertainmentnetwork.com'] },
  { name: 'Steam', category: 'gaming', suffixes: ['steampowered.com', 'steamcommunity.com', 'steamstatic.com', 'steamcontent.com'] },
  { name: 'Nintendo', category: 'gaming', suffixes: ['nintendo.com', 'nintendo.net'] },
  { name: 'ChatGPT', category: 'ai', suffixes: ['chatgpt.com', 'openai.com', 'oaiusercontent.com'] },
  { name: 'Character.AI', category: 'ai', suffixes: ['character.ai'] },
  { name: 'Claude', category: 'ai', suffixes: ['claude.ai'] },
  { name: 'Gemini', category: 'ai', suffixes: ['gemini.google.com'] },
];

/**
 * Lookups devices make on their own (updates, ads, trackers, content delivery networks,
 * clock sync). Hidden by default so the list shows what people actually opened.
 */
export const BACKGROUND_SUFFIXES = [
  'arpa', 'local', 'lan', 'home', 'localdomain',
  // connectivity checks / clock sync
  'msftconnecttest.com', 'msftncsi.com', 'captive.apple.com', 'connectivitycheck.gstatic.com',
  'ntp.org', 'time.windows.com', 'time.apple.com', 'time.google.com',
  // OS / app updates and telemetry
  'windowsupdate.com', 'update.microsoft.com', 'delivery.mp.microsoft.com', 'events.data.microsoft.com',
  'data.microsoft.com', 'smartscreen.microsoft.com', 'msedge.net', 'trafficmanager.net', 'azureedge.net',
  'push.apple.com', 'apple-dns.net', 'mzstatic.com', 'icloud-content.com', 'aaplimg.com',
  'samsungcloudsolution.com', 'samsungosp.com', 'samsungqbe.com', 'samsungcloud.com', 'samsungapps.com',
  'crashlytics.com', 'app-measurement.com', 'firebaseinstallations.googleapis.com', 'firebaselogging-pa.googleapis.com',
  'gstatic.com', 'googleapis.com', 'googleusercontent.com', 'gvt1.com', 'gvt2.com', '1e100.net',
  // ads and trackers
  'doubleclick.net', 'googlesyndication.com', 'googleadservices.com', 'google-analytics.com', 'googletagmanager.com',
  'adnxs.com', 'adsrvr.org', 'criteo.com', 'scorecardresearch.com', 'amazon-adsystem.com', 'moatads.com',
  'branch.io', 'appsflyer.com', 'adjust.com', 'onesignal.com',
  'intergient.com', 'btloader.com', 'smartadserver.com', 'pubmatic.com', 'rubiconproject.com', 'openx.net',
  'casalemedia.com', 'indexww.com', '3lift.com', 'sharethrough.com', 'teads.tv', 'yieldmo.com', 'media.net',
  'bidswitch.net', 'lijit.com', '33across.com', 'gumgum.com', 'id5-sync.com', 'quantserve.com', 'quantcount.com',
  'taboola.com', 'outbrain.com', 'hotjar.com', 'clarity.ms', 'adsafeprotected.com', 'doubleverify.com',
  'rlcdn.com', 'demdex.net', 'omtrdc.net', 'everesttech.net', 'bluekai.com', 'krxd.net', 'agkn.com',
  'contextweb.com', 'sonobi.com', 'adform.net', 'yahoo.net', 'ads.yahoo.com', 'advertising.com',
  'unityads.unity3d.com', 'applovin.com', 'applvn.com', 'vungle.com',
  'inmobi.com', 'chartboost.com', 'ironsrc.com', 'ironsrc.mobi', 'mopub.com', 'liftoff.io',
  'privacymanager.io', 'cookielaw.org', 'onetrust.com', 'consensu.org', 'usercentrics.eu', 'trustarc.com',
  'newrelic.com', 'nr-data.net', 'sentry.io', 'bugsnag.com', 'segment.io', 'segment.com', 'mixpanel.com', 'amplitude.com',
  // content delivery networks / cloud hosting
  'akamai.net', 'akamaiedge.net', 'akamaized.net', 'akamaihd.net', 'edgekey.net', 'edgesuite.net',
  'cloudfront.net', 'fastly.net', 'fastly-edge.com', 'cloudflare.com', 'cloudflare-dns.com',
  'amazonaws.com', 'azure.com', 'windows.net', 'llnwd.net',
  // smart home gadgets
  'wyze.com', 'wyzecam.com', 'tplinkcloud.com', 'tuyaus.com', 'amazonalexa.com', 'ring.com', 'schlage.com', 'allegion.com',
  'epson.net', 'epsonconnect.com',
];

const matches = (domain: string, suffix: string) => domain === suffix || domain.endsWith('.' + suffix);

export function normalizeDomain(name: string): string {
  return name.trim().toLowerCase().replace(/\.+$/, '');
}

/** "video-lax1.tiktokcdn-us.com" -> "tiktokcdn-us.com" */
export function siteOf(domain: string): string {
  return getDomain(domain) ?? domain;
}

export function appOf(domain: string): AppDef | null {
  return APPS.find((a) => a.suffixes.some((s) => matches(domain, s))) ?? null;
}

/**
 * Hosts that belong to an app but still run on their own - thumbnail prefetch,
 * notification and account sync - so they fire all night even when nobody is using
 * the app. They are treated as background so they never count toward a daily time
 * limit. Real use still counts: page loads (youtube.com) and video playback
 * (googlevideo.com) are not on this list.
 */
export const APP_BACKGROUND_SUFFIXES = [
  'ytimg.com',               // YouTube thumbnails (images, like search-result pictures)
  'youtubei.googleapis.com', // YouTube app API: sync, notifications, feed prefetch
];

export function isBackground(domain: string): boolean {
  if (!domain.includes('.')) return true;
  if (APP_BACKGROUND_SUFFIXES.some((s) => matches(domain, s))) return true;
  if (appOf(domain)) return false;
  return BACKGROUND_SUFFIXES.some((s) => matches(domain, s));
}

export interface Classified { domain: string; site: string; app: string | null; category: AppCategory | null; background: boolean }

export function classify(rawName: string): Classified {
  const domain = normalizeDomain(rawName);
  const app = appOf(domain);
  return {
    domain,
    site: siteOf(domain),
    app: app?.name ?? null,
    category: app?.category ?? null,
    background: isBackground(domain),
  };
}

export function categoryOfApp(name: string): AppCategory | null {
  return APPS.find((a) => a.name === name)?.category ?? null;
}
