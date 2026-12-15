import type { FrameLocator, Locator, Page } from 'playwright';
import { BasePlatformHandler } from './base.js';
import { log } from '../utils/logger.js';
import type { BrowserManager } from '../browser/manager.js';
import type { RateLimiter } from '../utils/rate-limiter.js';
import type {
  ActionResult,
  LikePayload,
  CommentPayload,
  FollowPayload,
  DMPayload,
  PostPayload,
  ThreadsProfile,
} from '../types/index.js';

/** Threads text posts are capped at 500 characters. */
const MAX_TEXT_LENGTH = 500;

const SELECTORS = {
  navCreate: 'svg[aria-label="Create"], [aria-label="Create"], [aria-label="New thread"]',
  loginUsername: 'input[name="username"], input[autocomplete="username"], input[aria-label*="username" i], input[aria-label*="phone" i], input[aria-label*="email" i], input[placeholder*="Username" i], input[placeholder*="Mobile number" i]',
  loginPassword: 'input[name="password"], input[type="password"]',
  loginButton: 'button[type="submit"], button:has-text("Log in"), div[role="button"]:has-text("Log in")',
  loginWithInstagram: 'button:has-text("Log in with Instagram"), div[role="button"]:has-text("Log in with Instagram"), button:has-text("Continue with Instagram"), div[role="button"]:has-text("Continue with Instagram")',
  useAnotherProfile: 'button:has-text("Use another profile"), div[role="button"]:has-text("Use another profile")',
  postCard: '[data-pressable-container="true"]',
  likePath: 'M16.5 2c-1.666',
  replyPath: 'M12 3a9 9 0 0 0 0 18',
  repostPath: 'M4.516 6.999',
  sendPath: 'M11.98 22.499',
  textbox: 'div[role="textbox"][contenteditable="true"], [data-lexical-editor="true"]',
  dialogTextbox: 'div[role="dialog"] div[role="textbox"][contenteditable="true"], div[role="dialog"] [data-lexical-editor="true"]',
  postLink: 'a[href*="/post/"]',
  profileLink: 'a[href^="/@"]',
  postText: '[data-testid="post-text"], div[dir="auto"] span',
  verified: 'svg[aria-label="Verified"]',
  messageIcon: 'svg[aria-label="Message"]',
  fileInput: 'input[type="file"]',
};

export interface ThreadsPost {
  url: string;
  author?: string;
  preview?: string;
}

export class ThreadsHandler extends BasePlatformHandler {
  private readonly baseUrl = 'https://www.threads.com';

  constructor(browserManager: BrowserManager, rateLimiter: RateLimiter) {
    super('threads', browserManager, rateLimiter);
  }

  async isLoggedIn(): Promise<boolean> {
    try {
      const page = await this.getPage();
      const url = page.url();
      if (!url.includes('threads.com') || url === 'about:blank') {
        await this.navigate(`${this.baseUrl}/`);
      }
      await this.dismissPopups();
      return await this.sessionIsActive();
    } catch (error) {
      log.error('Error checking Threads login status', { error: String(error) });
      return false;
    }
  }

  async login(): Promise<boolean> {
    const username = process.env.THREADS_USERNAME || process.env.INSTAGRAM_USERNAME;
    const password = process.env.THREADS_PASSWORD || process.env.INSTAGRAM_PASSWORD;
    if (username && password) {
      return this.loginWithCredentials(username, password);
    }

    try {
      log.info('Starting Threads login...');
      await this.prepareLogin();
      if (await this.finishIfLoggedIn()) return true;
      if (await this.continueAsSavedProfile()) {
        return this.waitUntilLoggedIn(90000);
      }

      await this.navigate(`${this.baseUrl}/login`);
      await this.delay();
      await this.dismissPopups();
      if (await this.finishIfLoggedIn()) return true;

      const hasLoginForm = await this.waitForElement(SELECTORS.loginUsername, 15000);
      if (!hasLoginForm) {
        log.error('Threads login form not found');
        return false;
      }

      log.info('Threads login form ready. Enter your Instagram credentials in the browser.');
      log.info('Waiting for login to complete...');
      return await this.waitUntilLoggedIn(120000);
    } catch (error) {
      log.error('Threads login failed', { error: String(error) });
      return false;
    }
  }

  async loginWithCredentials(username: string, password: string): Promise<boolean> {
    try {
      log.info('Starting Threads headless login...');
      await this.prepareLogin();
      if (await this.finishIfLoggedIn()) return true;

      if (await this.continueAsSavedProfile()) {
        const reused = await this.waitUntilLoggedIn(45000);
        if (reused) return true;
      }

      await this.navigate(`${this.baseUrl}/login`);
      await this.delay();
      await this.dismissPopups();
      if (await this.finishIfLoggedIn()) return true;
      if (await this.continueAsSavedProfile()) {
        const reused = await this.waitUntilLoggedIn(45000);
        if (reused) return true;
      }

      const page = await this.getPage();
      await page.screenshot({ path: './sessions/debug-threads-login.png' }).catch(() => undefined);

      const useAnother = page.locator(SELECTORS.useAnotherProfile).first();
      if (await useAnother.isVisible().catch(() => false)) {
        log.info('Clicking "Use another profile"');
        await this.clickLocator(useAnother);
        await this.delay();
      }

      if (!(await this.loginFieldVisible())) {
        await this.openInstagramLogin();
      }

      const filled = await this.fillLoginForm(username, password);
      if (!filled) {
        await page.screenshot({ path: './sessions/debug-threads-login.png' }).catch(() => undefined);
        log.error('Threads login form not found');
        return false;
      }

      log.info('Submitted Threads login. Approve 2FA in the browser if it appears.');
      const ok = await this.waitUntilLoggedIn(90000);
      if (!ok) {
        await page.screenshot({ path: './sessions/debug-threads-timeout.png' }).catch(() => undefined);
        const url = page.url();
        if (url.includes('auth_platform') || url.includes('recaptcha')) {
          log.error('Threads is showing a reCAPTCHA checkpoint. Headless login cannot clear it. Keep the Instagram session logged in and retry so Threads can continue as that profile.', { url });
        } else {
          log.error('Threads login timeout', { url });
        }
      }
      return ok;
    } catch (error) {
      log.error('Threads login failed', { error: String(error) });
      return false;
    }
  }

  async logout(): Promise<void> {
    try {
      await this.browserManager.closeContext('threads');
      log.info('Logged out of Threads');
    } catch (error) {
      log.error('Error logging out of Threads', { error: String(error) });
    }
  }

  async like(payload: LikePayload): Promise<ActionResult> {
    const startTime = Date.now();
    const url = this.normalizePostUrl(payload.url);
    const { allowed, status } = await this.checkAndRecordAction('like');
    if (!allowed) {
      return this.createErrorResult('like', url, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Liking Threads post', { url });
      await this.warmUpOnHome();
      await this.navigate(url);
      await this.think();

      const blocked = await this.loginWallResult('like', url, startTime, status);
      if (blocked) return blocked;

      const card = await this.mainPostCard();
      const meta = await this.readCardMeta(card);

      const likeButton = this.actionButton(card, SELECTORS.likePath);
      const likeVisible = await likeButton.isVisible().catch(() => false);
      if (!likeVisible && !(await this.cardHasRedIcon(card))) {
        await this.screenshot('debug-threads-like-not-found.png');
        return this.createErrorResult('like', url, 'Like button not found', startTime, status);
      }

      if (await this.likeIsOn(card, likeButton)) {
        log.info('Post already liked');
        return this.withData(this.createResult('like', url, startTime, status, {
          postUrl: url,
          author: meta.author,
          preview: meta.preview,
          actions: ['❤️ Already Liked'],
        }), { postUrl: url, author: meta.author, preview: meta.preview });
      }

      if (!likeVisible || !(await this.pointerClick(likeButton))) {
        return this.createErrorResult('like', url, 'Like button not found', startTime, status);
      }
      await this.pause();

      if (await this.likeIsOn(card, likeButton)) {
        await this.recordAction('like');
        log.info('Successfully liked Threads post');
        return this.withData(this.createResult('like', url, startTime, status, {
          postUrl: url,
          author: meta.author,
          preview: meta.preview,
          actions: ['❤️ Liked'],
        }), { postUrl: url, author: meta.author, preview: meta.preview });
      }

      await this.screenshot('debug-threads-like-verify-failed.png');
      log.warn('Threads like was not confirmed', { fills: await this.buttonFills(card) });
      return this.createErrorResult('like', url, 'Like action failed', startTime, status);
    } catch (error) {
      log.error('Error liking Threads post', { error: String(error) });
      return this.createErrorResult('like', url, String(error), startTime, status);
    }
  }

  async comment(payload: CommentPayload): Promise<ActionResult> {
    const startTime = Date.now();
    const url = this.normalizePostUrl(payload.url);
    const text = this.sanitizeText(payload.text);
    const tooLong = this.textTooLong(text);
    if (tooLong) {
      return this.createErrorResult('comment', url, tooLong, startTime);
    }

    const { allowed, status } = await this.checkAndRecordAction('comment');
    if (!allowed) {
      return this.createErrorResult('comment', url, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Replying on Threads', { url });
      await this.warmUpOnHome();
      await this.navigate(url);
      await this.think();

      const blocked = await this.loginWallResult('comment', url, startTime, status);
      if (blocked) return blocked;

      if (await this.replyLanded(text.slice(0, 40))) {
        log.info('Reply already on the thread');
        return this.withData(this.createResult('comment', url, startTime, status, {
          postUrl: url,
          commentText: text,
          actions: ['💬 Already Replied'],
        }), { postUrl: url, commentText: text });
      }

      const card = await this.mainPostCard();
      const box = card.locator('div[role="textbox"][contenteditable="true"]').last();
      if (!(await box.isVisible().catch(() => false))) {
        const replyButton = this.actionButton(card, SELECTORS.replyPath);
        if (!(await replyButton.isVisible().catch(() => false)) || !(await this.pointerClick(replyButton))) {
          await this.screenshot('debug-threads-reply-not-found.png');
          return this.createErrorResult('comment', url, 'Reply button not found', startTime, status);
        }
        await this.pause();
      }
      if (!(await box.isVisible().catch(() => false))) {
        await this.screenshot('debug-threads-reply-input.png');
        return this.createErrorResult('comment', url, 'Reply input not found', startTime, status);
      }

      await this.typeInto(box, text);
      const submit = await this.replySubmit(card);
      if (!(await submit.isVisible().catch(() => false)) || !(await this.pointerClick(submit))) {
        return this.createErrorResult('comment', url, 'Reply submit button not found', startTime, status);
      }

      const posted = await this.replyVisible(text);
      if (!posted) {
        await this.screenshot('debug-threads-reply-verify-failed.png');
        return this.createErrorResult('comment', url, 'Reply was not confirmed', startTime, status);
      }
      await this.recordAction('comment');
      log.info('Successfully replied on Threads');
      return this.withData(this.createResult('comment', url, startTime, status, {
        postUrl: url,
        commentText: text,
        actions: ['💬 Replied'],
      }), { postUrl: url, commentText: text });
    } catch (error) {
      log.error('Error replying on Threads', { error: String(error) });
      return this.createErrorResult('comment', url, String(error), startTime, status);
    }
  }

  async follow(payload: FollowPayload): Promise<ActionResult> {
    const startTime = Date.now();
    const username = this.normalizeUsername(payload.username);
    const profileUrl = this.profileUrl(username);
    const { allowed, status } = await this.checkAndRecordAction('follow');
    if (!allowed) {
      return this.createErrorResult('follow', username, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Following Threads user', { username });
      await this.navigate(profileUrl);
      await this.think();
      await this.dismissPopups();

      const blocked = await this.loginWallResult('follow', username, startTime, status);
      if (blocked) return blocked;

      if (await this.findProfileButton('Following')) {
        log.info('Already following user');
        return this.withData(this.createResult('follow', username, startTime, status, {
          profileUrl,
          username,
          actions: ['👥 Already Following'],
        }), { profileUrl, username });
      }

      const followButton = await this.findProfileButton('Follow');
      if (!followButton) {
        await this.screenshot('debug-threads-follow-not-found.png');
        return this.createErrorResult('follow', username, 'Follow button not found', startTime, status);
      }

      await this.clickLocator(followButton);
      await this.delay();

      const page = await this.getPage();
      const requested = page.locator('div[role="button"]:text-is("Requested"), button:text-is("Requested")').first();
      if (await this.findProfileButton('Following') || await requested.isVisible().catch(() => false)) {
        await this.recordAction('follow');
        log.info('Successfully followed Threads user');
        return this.withData(this.createResult('follow', username, startTime, status, {
          profileUrl,
          username,
          actions: ['👥 Followed'],
        }), { profileUrl, username });
      }

      await this.screenshot('debug-threads-follow-verify-failed.png');
      return this.createErrorResult('follow', username, 'Follow action failed', startTime, status);
    } catch (error) {
      log.error('Error following Threads user', { error: String(error) });
      return this.createErrorResult('follow', username, String(error), startTime, status);
    }
  }

  async unfollow(payload: FollowPayload): Promise<ActionResult> {
    const startTime = Date.now();
    const username = this.normalizeUsername(payload.username);
    const profileUrl = this.profileUrl(username);
    const { allowed, status } = await this.checkAndRecordAction('follow');
    if (!allowed) {
      return this.createErrorResult('unfollow', username, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Unfollowing Threads user', { username });
      await this.navigate(profileUrl);
      await this.think();

      const blocked = await this.loginWallResult('unfollow', username, startTime, status);
      if (blocked) return blocked;

      const following = await this.findProfileButton('Following');
      if (!following) {
        log.info('Not following user');
        return this.withData(this.createResult('unfollow', username, startTime, status, {
          profileUrl,
          actions: ['👋 Not Following'],
        }), { profileUrl });
      }

      await this.clickLocator(following);
      await this.pause();

      const page = await this.getPage();
      const confirm = page.locator('div[role="dialog"] div[role="button"]:text-is("Unfollow"), div[role="dialog"] button:text-is("Unfollow"), div[role="button"]:text-is("Unfollow")').first();
      if (await confirm.isVisible().catch(() => false)) {
        await this.clickLocator(confirm);
        await this.delay();
      }

      if (await this.findProfileButton('Follow')) {
        await this.recordAction('follow');
        log.info('Successfully unfollowed Threads user');
        return this.withData(this.createResult('unfollow', username, startTime, status, {
          profileUrl,
          actions: ['👋 Unfollowed'],
        }), { profileUrl });
      }

      return this.createErrorResult('unfollow', username, 'Unfollow action failed', startTime, status);
    } catch (error) {
      log.error('Error unfollowing Threads user', { error: String(error) });
      return this.createErrorResult('unfollow', username, String(error), startTime, status);
    }
  }

  async dm(payload: DMPayload): Promise<ActionResult> {
    const startTime = Date.now();
    const username = this.normalizeUsername(payload.username);
    const profileUrl = this.profileUrl(username);
    const { allowed, status } = await this.checkAndRecordAction('dm');
    if (!allowed) {
      return this.createErrorResult('dm', username, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Sending Threads DM', { username });
      await this.warmUpOnHome();
      await this.navigate(profileUrl);
      await this.think();

      const blocked = await this.loginWallResult('dm', username, startTime, status);
      if (blocked) return blocked;

      const messageButton = await this.findProfileButton('Message');
      const page = await this.getPage();
      if (messageButton) {
        await this.clickLocator(messageButton);
      } else {
        const icon = page.locator(SELECTORS.messageIcon).first();
        if (await icon.isVisible().catch(() => false)) {
          await this.clickLocator(icon);
        } else {
          await this.screenshot(`debug-threads-dm-${username}.png`);
          return this.createErrorResult('dm', username, 'Message button not found. Threads only shows it when this account accepts messages.', startTime, status);
        }
      }

      await this.delay();
      const box = await this.composerBox();
      if (!box) {
        return this.createErrorResult('dm', username, 'DM input not found', startTime, status);
      }

      await this.typeInto(box, payload.message);
      const send = page.locator('div[role="button"]:text-is("Send"), button:text-is("Send")').last();
      if (await send.isVisible().catch(() => false)) {
        await this.clickLocator(send);
      } else {
        await page.keyboard.press('Enter');
      }

      await this.delay();
      await this.recordAction('dm');
      log.info('Successfully sent Threads DM');
      return this.withData(this.createResult('dm', username, startTime, status, {
        profileUrl,
        messagePreview: payload.message,
        actions: ['✉️ DM Sent'],
      }), { profileUrl, messagePreview: payload.message });
    } catch (error) {
      log.error('Error sending Threads DM', { error: String(error) });
      return this.createErrorResult('dm', username, String(error), startTime, status);
    }
  }

  async post(payload: PostPayload): Promise<ActionResult> {
    const startTime = Date.now();
    const text = this.sanitizeText(payload.text);
    const tooLong = this.textTooLong(text);
    if (tooLong) {
      return this.createErrorResult('post', text.slice(0, 50), tooLong, startTime);
    }

    const { allowed, status } = await this.checkAndRecordAction('post');
    if (!allowed) {
      return this.createErrorResult('post', text.slice(0, 50), 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Posting on Threads', { text: text.slice(0, 50) });
      await this.navigate(`${this.baseUrl}/`);
      await this.dismissPopups();

      const sessionError = await this.sessionExpiredReason();
      if (sessionError) {
        await this.screenshot('debug-threads-compose.png');
        log.warn('Threads post blocked', { error: sessionError });
        return this.createErrorResult('post', text.slice(0, 50), sessionError, startTime, status);
      }

      const username = await this.ownUsername();
      const knownPosts = username ? await this.collectPostHrefs(username) : new Set<string>();
      if (username) {
        await this.navigate(`${this.baseUrl}/`);
        await this.dismissPopups();
      }

      if (!(await this.openComposer())) {
        await this.screenshot('debug-threads-compose.png');
        log.warn('Threads composer not found', { url: (await this.getPage()).url() });
        return this.createErrorResult('post', text.slice(0, 50), 'Composer not found', startTime, status);
      }

      const box = await this.composerBox();
      if (!box) {
        return this.createErrorResult('post', text.slice(0, 50), 'Post input not found', startTime, status);
      }

      await this.typeInto(box, text);
      await this.attachMedia(payload.media);

      if (!(await this.submitComposer())) {
        return this.createErrorResult('post', text.slice(0, 50), 'Post button not found', startTime, status);
      }

      const postUrl = await this.waitForNewPost(username, text, knownPosts);
      if (!postUrl) {
        await this.screenshot('debug-threads-compose.png');
        log.warn('Threads post was not confirmed on the profile');
        return this.createErrorResult('post', text.slice(0, 50), 'Post was not confirmed on the profile', startTime, status);
      }
      await this.recordAction('post');
      log.info('Successfully posted on Threads', { postUrl });
      return this.withData(this.createResult('post', text.slice(0, 50), startTime, status, {
        commentText: text,
        postUrl,
        actions: ['📝 Posted'],
      }), { postUrl, commentText: text });
    } catch (error) {
      log.error('Error posting on Threads', { error: String(error) });
      return this.createErrorResult('post', text.slice(0, 50), String(error), startTime, status);
    }
  }

  async repost(urlInput: string): Promise<ActionResult> {
    const startTime = Date.now();
    const url = this.normalizePostUrl(urlInput);
    const { allowed, status } = await this.checkAndRecordAction('repost');
    if (!allowed) {
      return this.createErrorResult('repost', url, 'Rate limit exceeded', startTime, status);
    }

    try {
      log.info('Reposting on Threads', { url });
      await this.navigate(url);
      await this.think();

      const blocked = await this.loginWallResult('repost', url, startTime, status);
      if (blocked) return blocked;

      const card = await this.mainPostCard();
      const repostButton = this.actionButton(card, SELECTORS.repostPath);
      if (!(await repostButton.isVisible().catch(() => false))) {
        await this.screenshot('debug-threads-repost-not-found.png');
        return this.createErrorResult('repost', url, 'Repost button not found', startTime, status);
      }

      await this.clickLocator(repostButton);
      await this.pause();

      const choice = await this.chooseRepostMenu();
      if (choice === 'already') {
        log.info('Already reposted');
        await this.dismissMenu();
        return this.withData(this.createResult('repost', url, startTime, status, {
          postUrl: url,
          actions: ['🔁 Already Reposted'],
        }), { postUrl: url });
      }
      if (choice !== 'reposted') {
        await this.screenshot('debug-threads-repost-menu.png');
        return this.createErrorResult('repost', url, 'Repost menu item not found', startTime, status);
      }

      await this.delay();
      await this.recordAction('repost');
      log.info('Successfully reposted');
      return this.withData(this.createResult('repost', url, startTime, status, {
        postUrl: url,
        actions: ['🔁 Reposted'],
      }), { postUrl: url });
    } catch (error) {
      log.error('Error reposting on Threads', { error: String(error) });
      return this.createErrorResult('repost', url, String(error), startTime, status);
    }
  }

  async getProfile(usernameInput: string): Promise<ThreadsProfile> {
    const username = this.normalizeUsername(usernameInput);
    const profileUrl = this.profileUrl(username);
    try {
      log.info('Getting Threads profile', { username });
      await this.navigate(profileUrl);
      await this.think();

      const page = await this.getPage();
      const profile: ThreadsProfile = { username, profileUrl };

      const displayName = await page.locator('h1, header span').first().textContent().catch(() => null);
      if (displayName && displayName.replace('@', '').trim() !== username) {
        profile.displayName = displayName.trim();
      }

      const body = (await page.locator('main').innerText().catch(() => '')) || '';
      const bioLine = body.split('\n').map((line) => line.trim()).find((line) =>
        line.length > 0 &&
        line !== username &&
        line !== profile.displayName &&
        !/followers|following/i.test(line)
      );
      if (bioLine) profile.bio = bioLine;

      const followersMatch = body.match(/([\d.,]+[KMB]?)\s+followers/i);
      if (followersMatch) profile.followers = this.parseCount(followersMatch[1]);
      const followingMatch = body.match(/([\d.,]+[KMB]?)\s+following/i);
      if (followingMatch) profile.following = this.parseCount(followingMatch[1]);

      profile.isVerified = await this.elementExists(SELECTORS.verified);
      log.info('Got Threads profile', { profile });
      return profile;
    } catch (error) {
      log.error('Error getting Threads profile', { error: String(error) });
      return { username, profileUrl };
    }
  }

  async getRecentPosts(usernameInput: string, limit: number = 5): Promise<string[]> {
    const username = this.normalizeUsername(usernameInput);
    try {
      log.info('Getting recent Threads posts', { username, limit });
      await this.navigate(this.profileUrl(username));
      await this.think();
      const page = await this.getPage();
      await page.locator(SELECTORS.postLink).first().waitFor({ timeout: 8000 }).catch(() => undefined);
      const posts = await this.extractPosts(limit);
      return posts.map((post) => post.url);
    } catch (error) {
      log.error('Error getting recent Threads posts', { error: String(error) });
      return [];
    }
  }

  async search(query: string, limit: number = 10): Promise<{ posts: ThreadsPost[] }> {
    try {
      log.info('Searching Threads', { query, limit });
      const searchUrl = `${this.baseUrl}/search?q=${encodeURIComponent(query)}&serp_type=default`;
      await this.navigate(searchUrl);
      await this.think();

      const page = await this.getPage();
      const input = page.locator('input[placeholder="Search"]').first();
      if (await input.isVisible().catch(() => false)) {
        const current = await input.inputValue().catch(() => '');
        if (!current) {
          await input.click();
          await page.keyboard.type(query, { delay: 40 });
          await page.keyboard.press('Enter');
          await this.delay();
        }
      }

      const scrolls = 2 + Math.min(4, Math.ceil(limit / 3));
      for (let i = 0; i < scrolls; i++) {
        await page.mouse.wheel(0, 700 + Math.floor(Math.random() * 400));
        await page.waitForTimeout(800 + Math.floor(Math.random() * 600));
      }

      const posts = await this.extractPosts(limit);
      log.info('Threads search complete', { query, postsFound: posts.length });
      return { posts };
    } catch (error) {
      log.error('Error searching Threads', { error: String(error) });
      return { posts: [] };
    }
  }

  private async warmUpOnHome(): Promise<void> {
    await this.navigate(`${this.baseUrl}/`);
    await this.dismissPopups();
    await this.warmUp({ scrollCount: 2 + Math.floor(Math.random() * 2) });
  }

  private async prepareLogin(): Promise<void> {
    await this.browserManager.seedCookiesFrom('instagram', 'threads');
    await this.navigate(`${this.baseUrl}/`);
    await this.delay();
    await this.dismissPopups();
  }

  private async finishIfLoggedIn(): Promise<boolean> {
    if (!(await this.alreadyOnHome())) return false;
    log.info('Already logged in to Threads');
    await this.browserManager.saveSession('threads');
    return true;
  }

  /**
   * A live Instagram session turns the Threads gate into a profile button
   * ("cryptgreg / Cryptgreg Research") instead of a username form.
   * Clicking that button is what issues a fresh threads.com sessionid.
   */
  private async continueAsSavedProfile(): Promise<boolean> {
    const page = await this.getPage();
    const dialog = page.locator('div[role="dialog"]').filter({ hasText: 'Say more with Threads' }).first();
    if (!(await dialog.isVisible().catch(() => false))) return false;

    const buttons = dialog.locator('div[role="button"], button');
    const count = await buttons.count();
    for (let i = 0; i < count; i++) {
      const button = buttons.nth(i);
      if (!(await button.isVisible().catch(() => false))) continue;
      const text = ((await button.innerText().catch(() => '')) || '').replace(/\s+/g, ' ').trim();
      if (!text) continue;
      if (/instagram|log in|sign up|cookie|allow|not now/i.test(text)) continue;
      log.info('Continuing as saved Instagram profile', { profile: text.slice(0, 80) });
      await this.clickLocator(button);
      return true;
    }
    return false;
  }

  private async openInstagramLogin(): Promise<boolean> {
    const page = await this.getPage();
    const button = page.locator(SELECTORS.loginWithInstagram).first();
    if (!(await button.isVisible().catch(() => false))) return false;
    log.info('Opening Instagram login');
    await this.clickLocator(button);
    await this.delay();
    return true;
  }

  private async loginFieldVisible(): Promise<boolean> {
    const page = await this.getPage();
    return page.locator(SELECTORS.loginUsername).first().isVisible().catch(() => false);
  }

  private async alreadyOnHome(): Promise<boolean> {
    return this.sessionIsActive();
  }

  private async waitUntilLoggedIn(timeout: number): Promise<boolean> {
    const start = Date.now();
    while (Date.now() - start < timeout) {
      const page = await this.getPage();
      const url = page.url();
      if (url.includes('/challenge') || url.includes('two_factor') || url.includes('auth_platform')) {
        log.info('Checkpoint or 2FA is showing. Approve it to finish login.');
      }
      if (await this.sessionIsActive()) {
        await this.dismissPopups();
        const save = page.locator('button:has-text("Save info"), div[role="button"]:has-text("Save info")').first();
        if (await save.isVisible().catch(() => false)) {
          await save.click().catch(() => undefined);
          await this.pause();
        }
        await this.browserManager.saveSession('threads');
        log.info('Threads login successful');
        return true;
      }
      await new Promise((resolve) => setTimeout(resolve, 1500));
    }
    return false;
  }

  private async fillLoginForm(username: string, password: string): Promise<boolean> {
    const page = await this.getPage();
    const roots: Array<PageRoot> = [page];
    const frame = page.frameLocator('iframe');
    if (await frame.locator(SELECTORS.loginUsername).count().catch(() => 0) > 0) {
      roots.unshift(frame);
    }

    for (const root of roots) {
      const user = root.locator(SELECTORS.loginUsername).first();
      if (!(await user.isVisible().catch(() => false))) continue;
      await user.click();
      await user.fill('');
      await user.pressSequentially(username, { delay: 45 });
      await this.pause();

      const pass = root.locator(SELECTORS.loginPassword).first();
      if (!(await pass.isVisible().catch(() => false))) continue;
      await pass.click();
      await pass.fill('');
      await pass.pressSequentially(password, { delay: 45 });
      await this.pause();

      const submit = root.locator(SELECTORS.loginButton).first();
      if (await submit.isVisible().catch(() => false)) {
        await submit.click();
      } else {
        await pass.press('Enter');
      }
      return true;
    }
    return false;
  }

  private async dismissPopups(): Promise<void> {
    const page = await this.getPage();
    const selectors = [
      'button:has-text("Allow all cookies")',
      'button:has-text("Accept all")',
      'button:has-text("Allow essential and optional cookies")',
      'button:has-text("Decline optional cookies")',
      'button:has-text("Not Now")',
      'div[role="button"]:has-text("Not now")',
      'div[role="button"]:has-text("Allow all cookies")',
    ];
    for (const selector of selectors) {
      const button = page.locator(selector).first();
      if (await button.isVisible().catch(() => false)) {
        await button.click({ force: true, timeout: 3000, noWaitAfter: true }).catch(() => undefined);
        await this.pause();
      }
    }

    const terms = page.getByText('By continuing, you agree', { exact: false }).first();
    if (await terms.isVisible().catch(() => false)) {
      const close = page.locator('[aria-label="Close"]').first();
      if (await close.isVisible().catch(() => false)) {
        await close.click({ force: true, timeout: 3000, noWaitAfter: true }).catch(() => undefined);
        await this.pause();
      }
    }
  }

  private actionButton(card: Locator, pathPrefix: string): Locator {
    return card.locator(`[role="button"]:has(svg path[d^="${pathPrefix}"])`).first();
  }

  /**
   * A liked heart is red. Threads reports that as rgb() or as
   * color(display-p3 1 0.18 0.25). An unliked heart stays near rgb(66, 66, 66).
   */
  private fillIsRed(fill: string): boolean {
    const rgb = String(fill).match(/rgba?\((\d+),\s*(\d+)/);
    if (rgb) return Number(rgb[1]) > 180 && Number(rgb[2]) < 100;
    const p3 = String(fill).match(/color\(display-p3\s+([0-9.]+)\s+([0-9.]+)/);
    if (p3) return Number(p3[1]) > 0.7 && Number(p3[2]) < 0.4;
    return false;
  }

  private async buttonFills(root: Locator): Promise<string[]> {
    const fills = await root.locator('[role="button"] svg path').evaluateAll((nodes) => {
      const view = globalThis as unknown as { getComputedStyle(target: unknown): { fill: string } };
      return nodes.slice(0, 24).map((node) => view.getComputedStyle(node).fill || '');
    }).catch(() => [] as string[]);
    return fills.map((fill) => String(fill));
  }

  private async cardHasRedIcon(card: Locator): Promise<boolean> {
    const fills = await this.buttonFills(card);
    return fills.some((fill) => this.fillIsRed(fill));
  }

  /**
   * Threads swaps the heart path after a like. Confirm either the outline
   * button turned red, or any action icon in the card is now red.
   */
  private async likeIsOn(card: Locator, likeButton: Locator): Promise<boolean> {
    if (await likeButton.count()) {
      const fill = await likeButton.locator('svg path').first().evaluate((node) => {
        const view = globalThis as unknown as { getComputedStyle(target: unknown): { fill: string } };
        return view.getComputedStyle(node).fill || '';
      }).catch(() => '');
      if (this.fillIsRed(String(fill))) return true;
    }
    return this.cardHasRedIcon(card);
  }

  private async replySubmit(card: Locator): Promise<Locator> {
    const inCard = this.actionButton(card, SELECTORS.sendPath);
    if (await inCard.isVisible().catch(() => false)) return inCard;
    const page = await this.getPage();
    return page.locator(`[role="button"]:has(svg path[d^="${SELECTORS.sendPath}"])`).last();
  }

  /**
   * A reply counts when its text is in a post card outside the composer.
   * Threads keeps the draft in the composer and shows "Posting..." until the
   * card appears, which can take longer than a few seconds.
   */
  private async replyLanded(snippet: string): Promise<boolean> {
    const page = await this.getPage();
    const found = await page.locator(SELECTORS.postCard).evaluateAll((cards, needle) => {
      const wanted = String(needle);
      return cards.some((card) => {
        const root = card as unknown as {
          textContent: string | null;
          querySelectorAll: (selector: string) => Iterable<{ textContent: string | null }>;
        };
        const editors = [...root.querySelectorAll('[role="textbox"]')].map((node) => node.textContent || '').join('\n');
        const text = root.textContent || '';
        return text.includes(wanted) && !editors.includes(wanted);
      });
    }, snippet).catch(() => false);
    return Boolean(found);
  }

  private async replyVisible(text: string): Promise<boolean> {
    const snippet = text.slice(0, 40);
    const page = await this.getPage();
    const deadline = Date.now() + 30000;
    let sawPosting = false;
    while (Date.now() < deadline) {
      if (await this.replyLanded(snippet)) return true;
      const posting = await page.getByText('Posting', { exact: false }).first().isVisible().catch(() => false);
      if (posting) sawPosting = true;
      await page.waitForTimeout(1000);
    }
    const landed = await this.replyLanded(snippet);
    if (!landed) log.warn('Threads reply was not confirmed', { sawPosting });
    return landed;
  }

  private async mainPostCard(): Promise<Locator> {
    const page = await this.getPage();
    const card = page.locator(SELECTORS.postCard).first();
    if (await card.count()) return card;
    return page.locator('main');
  }

  private async readCardMeta(card: Locator): Promise<{ author: string; preview: string }> {
    const authorHref = await card.locator(SELECTORS.profileLink).first().getAttribute('href').catch(() => null);
    const author = authorHref ? authorHref.replace(/^\/@/, '').split('/')[0] : '';
    const preview = ((await card.locator(SELECTORS.postText).first().textContent().catch(() => '')) || '').trim().slice(0, 100);
    return { author, preview };
  }

  private async openComposer(): Promise<boolean> {
    const page = await this.getPage();
    if (await this.composerBox(400)) return true;

    const openers = [
      page.locator('[aria-label="Empty text field. Type to compose a new post."]').first(),
      page.locator('[aria-label="New thread"]').first(),
      page.locator('[aria-label="Create"]').first(),
    ];
    for (const opener of openers) {
      if (!(await opener.isVisible().catch(() => false))) continue;
      log.info('Opening Threads composer');
      if (!(await this.pointerClick(opener))) continue;
      await this.pause();
      if (await this.composerBox(4000)) return true;
    }
    return false;
  }

  private async composerBox(timeout = 8000): Promise<Locator | null> {
    const page = await this.getPage();
    const selectors = [SELECTORS.dialogTextbox, SELECTORS.textbox];
    const deadline = Date.now() + timeout;
    do {
      for (const selector of selectors) {
        const box = page.locator(selector).last();
        if (await box.isVisible().catch(() => false)) return box;
      }
      if (Date.now() >= deadline) break;
      await page.waitForTimeout(250);
    } while (Date.now() < deadline);
    return null;
  }

  /**
   * The public feed still shows a Home icon. A live sessionid plus the absence
   * of the login wall is what distinguishes a signed-in Threads tab.
   */
  private async sessionIsActive(): Promise<boolean> {
    const page = await this.getPage();
    const url = page.url();
    if (!url.includes('threads.com') || url === 'about:blank') return false;
    if (url.includes('/login') || url.includes('instagram.com/accounts/login')) return false;
    if (await this.loginWallVisible()) return false;
    return this.hasAuthCookie();
  }

  private async sessionExpiredReason(): Promise<string | null> {
    if (await this.sessionIsActive()) return null;
    return 'Threads session expired. There is no composer until you log in again. Run: node dist/cli.js session login threads';
  }

  private async loginWallVisible(): Promise<boolean> {
    const page = await this.getPage();
    const dialog = page.locator('div[role="dialog"]').filter({ hasText: 'Say more with Threads' }).first();
    if (await dialog.isVisible().catch(() => false)) return true;
    const sidebar = page.getByText('Log in or sign up for Threads', { exact: false }).first();
    return sidebar.isVisible().catch(() => false);
  }

  private async hasAuthCookie(): Promise<boolean> {
    const page = await this.getPage();
    const cookies = await page.context().cookies('https://www.threads.com/');
    return cookies.some((cookie) => cookie.name === 'sessionid' && cookie.value && cookie.value !== 'deleted');
  }

  private async typeInto(locator: Locator, text: string): Promise<void> {
    if (!(await this.pointerClick(locator))) {
      throw new Error('Could not focus the Threads composer');
    }
    await this.pause();
    const page = await this.getPage();
    await page.keyboard.type(text, { delay: 30 });
    await this.pause();
  }

  private async submitComposer(): Promise<boolean> {
    const page = await this.getPage();
    const button = page.locator('div[role="dialog"] [role="button"], div[role="dialog"] button').filter({ hasText: /^Post$/ }).last();
    if (!(await button.isVisible().catch(() => false))) return false;
    if ((await button.getAttribute('aria-disabled').catch(() => null)) === 'true') return false;
    return this.pointerClick(button);
  }

  /**
   * Playwright's locator.click sends the timeout to Chromium and then waits
   * for that call to return. On the Threads composer the call can sit for
   * minutes after the click has already landed. A raw mouse event returns
   * as soon as the browser accepts it.
   */
  private async pointerClick(locator: Locator): Promise<boolean> {
    const box = await locator.boundingBox().catch(() => null);
    if (!box || box.width < 1 || box.height < 1) return false;
    const x = Math.round(box.x + box.width / 2);
    const y = Math.round(box.y + box.height / 2);
    const page = await this.getPage();
    const client = await page.context().newCDPSession(page);
    let timedOut = false;
    try {
      const run = async () => {
        await client.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x, y });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mousePressed',
          x,
          y,
          button: 'left',
          buttons: 1,
          clickCount: 1,
        });
        await client.send('Input.dispatchMouseEvent', {
          type: 'mouseReleased',
          x,
          y,
          button: 'left',
          buttons: 0,
          clickCount: 1,
        });
      };
      await Promise.race([
        run(),
        new Promise<never>((_, reject) => setTimeout(() => {
          timedOut = true;
          reject(new Error('pointer click timed out'));
        }, 8000)),
      ]);
      return true;
    } catch (error) {
      log.warn('Pointer click failed', { error: String(error).split('\n')[0] });
      return false;
    } finally {
      if (!timedOut) await client.detach().catch(() => undefined);
    }
  }

  private async ownUsername(): Promise<string | null> {
    const page = await this.getPage();
    const href = await page.locator('nav a[href^="/@"], [role="navigation"] a[href^="/@"]').first().getAttribute('href').catch(() => null);
    const match = href?.match(/^\/@([^/?#]+)/);
    return match ? match[1] : null;
  }

  private async collectPostHrefs(username: string): Promise<Set<string>> {
    await this.navigate(this.profileUrl(username));
    let posts = await this.extractPosts(8);
    if (posts.length === 0) {
      const page = await this.getPage();
      await page.waitForTimeout(1500);
      posts = await this.extractPosts(8);
    }
    return new Set(posts.map((post) => post.url));
  }

  private async waitForNewPost(username: string | null, text: string, known: Set<string>): Promise<string> {
    if (!username) return '';
    const snippet = text.slice(0, 40);
    await this.navigate(this.profileUrl(username));
    const page = await this.getPage();
    for (let attempt = 0; attempt < 5; attempt++) {
      if (attempt > 0) {
        await page.waitForTimeout(1500);
        await page.reload({ waitUntil: 'domcontentloaded' }).catch(() => undefined);
      }
      const posts = await this.extractPosts(8);
      const match = posts.find((post) => post.url && !known.has(post.url) && post.preview?.includes(snippet));
      if (match?.url) return match.url;
    }
    return '';
  }

  private async attachMedia(media?: string[]): Promise<void> {
    if (!media || media.length === 0) return;
    const page = await this.getPage();
    const input = page.locator(`div[role="dialog"] ${SELECTORS.fileInput}, ${SELECTORS.fileInput}`).first();
    if ((await input.count()) === 0) {
      log.warn('Threads media input not found, posting text only');
      return;
    }
    await input.setInputFiles(media);
    await this.pause();
  }



  private async chooseRepostMenu(): Promise<'reposted' | 'already' | 'missing'> {
    const page = await this.getPage();
    const buttons = page.locator('div[role="dialog"] div[role="button"], div[role="menu"] [role="menuitem"], div[role="menu"] div[role="button"]');
    await buttons.first().waitFor({ timeout: 4000 }).catch(() => undefined);
    const count = await buttons.count();
    for (let i = 0; i < count; i++) {
      const button = buttons.nth(i);
      const text = ((await button.innerText().catch(() => '')) || '').replace(/\s+/g, '');
      if (/^(Remove|Undo|Unrepost)/i.test(text)) {
        return 'already';
      }
      if (text === 'Repost' || text === 'RepostRepost') {
        await this.clickLocator(button);
        return 'reposted';
      }
    }
    return 'missing';
  }

  private async dismissMenu(): Promise<void> {
    const page = await this.getPage();
    await page.keyboard.press('Escape').catch(() => undefined);
  }

  private async findProfileButton(label: 'Follow' | 'Following' | 'Message'): Promise<Locator | null> {
    const page = await this.getPage();
    const buttons = page.locator(`div[role="button"]:text-is("${label}"), button:text-is("${label}")`);
    const count = Math.min(await buttons.count(), 12);
    let chosen: Locator | null = null;
    let bestScore = -1;
    for (let i = 0; i < count; i++) {
      const button = buttons.nth(i);
      if (!(await button.isVisible().catch(() => false))) continue;
      const box = await button.boundingBox();
      if (!box || box.y > 640) continue;
      const score = box.width - box.y / 10;
      if (score > bestScore) {
        bestScore = score;
        chosen = button;
      }
    }
    return chosen;
  }

  private async extractPosts(limit: number): Promise<ThreadsPost[]> {
    const page = await this.getPage();
    const cards = page.locator(SELECTORS.postCard);
    const count = Math.min(await cards.count(), Math.max(limit * 2, limit));
    const posts: ThreadsPost[] = [];
    const seen = new Set<string>();

    for (let i = 0; i < count; i++) {
      const card = cards.nth(i);
      const href = await card.locator(SELECTORS.postLink).first().getAttribute('href').catch(() => null);
      if (!href || !href.includes('/post/')) continue;
      const url = this.absoluteUrl(href);
      if (seen.has(url)) continue;
      seen.add(url);
      const authorHref = await card.locator(SELECTORS.profileLink).first().getAttribute('href').catch(() => null);
      const author = authorHref ? authorHref.replace(/^\/@/, '').split('/')[0] : undefined;
      const previewRaw = await card.locator(SELECTORS.postText).first().textContent().catch(() => null);
      posts.push({ url, author, preview: previewRaw?.trim().slice(0, 180) });
      if (posts.length >= limit) break;
    }

    if (posts.length === 0) {
      const links = page.locator(SELECTORS.postLink);
      const linkCount = Math.min(await links.count(), limit);
      for (let i = 0; i < linkCount; i++) {
        const href = await links.nth(i).getAttribute('href');
        if (!href) continue;
        const url = this.absoluteUrl(href);
        if (seen.has(url)) continue;
        seen.add(url);
        posts.push({ url });
        if (posts.length >= limit) break;
      }
    }

    return posts;
  }

  private async loginWallResult(
    action: 'like' | 'comment' | 'follow' | 'unfollow' | 'dm' | 'repost',
    target: string,
    startTime: number,
    status: ActionResult['rateLimit']
  ): Promise<ActionResult | null> {
    if (await this.sessionExpiredReason()) {
      await this.screenshot('debug-threads-login-redirect.png');
      return this.createErrorResult(action, target, 'Session expired. Run: node dist/cli.js session login threads', startTime, status);
    }
    return null;
  }

  private async clickLocator(locator: Locator): Promise<void> {
    await locator.scrollIntoViewIfNeeded().catch(() => undefined);
    await this.pause();
    try {
      await locator.click({ timeout: 5000, noWaitAfter: true });
    } catch (error) {
      const message = String(error);
      if (message.includes('click action done')) return;
      log.warn('Click intercepted, retrying with force', { error: message.split('\n')[0] });
      try {
        await locator.click({ force: true, timeout: 5000, noWaitAfter: true });
      } catch {
        await locator.dispatchEvent('click').catch(() => undefined);
      }
    }
  }

  private async screenshot(name: string): Promise<void> {
    const page = await this.getPage();
    await page.screenshot({ path: `./sessions/${name}` }).catch(() => undefined);
  }

  private textTooLong(text: string): string | null {
    if (text.length <= MAX_TEXT_LENGTH) return null;
    return `Threads posts are limited to ${MAX_TEXT_LENGTH} characters (got ${text.length})`;
  }

  private normalizeUsername(input: string): string {
    const trimmed = input.trim();
    const fromUrl = trimmed.match(/threads\.(?:com|net)\/@?([^/?#]+)/i);
    if (fromUrl) return fromUrl[1].replace(/^@/, '');
    return trimmed.replace(/^@/, '').replace(/\/$/, '');
  }

  private profileUrl(username: string): string {
    return `${this.baseUrl}/@${username}`;
  }

  private normalizePostUrl(url: string): string {
    let next = url.trim();
    if (next.startsWith('@')) {
      next = `${this.baseUrl}/${next}`;
    } else if (!next.startsWith('http')) {
      next = `${this.baseUrl}/${next.replace(/^\//, '')}`;
    }
    return next
      .replace('://threads.net', '://www.threads.com')
      .replace('://www.threads.net', '://www.threads.com');
  }

  private absoluteUrl(href: string): string {
    const clean = href.split('?')[0];
    if (clean.startsWith('http')) {
      return clean
        .replace('://threads.net', '://www.threads.com')
        .replace('://www.threads.net', '://www.threads.com');
    }
    return `${this.baseUrl}${clean.startsWith('/') ? clean : `/${clean}`}`;
  }

  private withData(result: ActionResult, data: Record<string, unknown>): ActionResult {
    result.data = data;
    return result;
  }

  private parseCount(text: string): number {
    const cleaned = text.replace(/,/g, '').trim();
    const match = cleaned.match(/^([\d.]+)([KMB])?$/i);
    if (!match) return 0;
    let num = parseFloat(match[1]);
    const suffix = match[2]?.toUpperCase();
    if (suffix === 'K') num *= 1000;
    else if (suffix === 'M') num *= 1000000;
    else if (suffix === 'B') num *= 1000000000;
    return Math.round(num);
  }
}

type PageRoot = Page | FrameLocator;
