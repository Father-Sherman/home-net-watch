import { describe, expect, it } from 'vitest';
import { classify, siteOf } from '../src/domains';

describe('classify', () => {
  it('maps app CDNs to the app name', () => {
    expect(classify('v16-webapp.tiktokcdn-us.com.').app).toBe('TikTok');
    expect(classify('rr3---sn-a5mekn7s.googlevideo.com').app).toBe('YouTube');
    expect(classify('scontent.cdninstagram.com').app).toBe('Instagram');
  });
  it('does not match lookalike domains', () => {
    expect(classify('nottiktok.com').app).toBeNull();
    expect(classify('notx.com').app).toBeNull();
  });
  it('flags background lookups', () => {
    expect(classify('settings-win.data.microsoft.com').background).toBe(true);
    expect(classify('stats.g.doubleclick.net').background).toBe(true);
    expect(classify('www.coolmathgames.com').background).toBe(false);
    expect(classify('wpad').background).toBe(true);
  });
  it('treats an app\'s own background infrastructure as background, real use as foreground', () => {
    // Thumbnail prefetch and the app API fire on their own (even overnight), so they
    // must not count as use - but they are still grouped under the app.
    expect(classify('i.ytimg.com').background).toBe(true);
    expect(classify('i.ytimg.com').app).toBe('YouTube');
    expect(classify('youtubei.googleapis.com').background).toBe(true);
    // Actually watching (video) or opening pages still counts as foreground use.
    expect(classify('rr3---sn-a5mekn7s.googlevideo.com').background).toBe(false);
    expect(classify('www.youtube.com').background).toBe(false);
  });
  it('normalizes case and trailing dots', () => {
    expect(classify('WWW.Example.COM.').domain).toBe('www.example.com');
  });
  it('groups subdomains under the site', () => {
    expect(siteOf('a.b.example.co.uk')).toBe('example.co.uk');
    expect(siteOf('www.roblox.com')).toBe('roblox.com');
  });
});
