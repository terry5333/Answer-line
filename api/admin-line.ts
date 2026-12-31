import { VercelRequest, VercelResponse } from '@vercel/node';
import axios from 'axios';
import crypto from 'crypto';
import { db } from './firebase';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const ADMIN_LINE_IDS = new Set([
  'U881e26d187dfd0b8da51094852484303',
]);

function getAdminTokenSecret(): string {
  return (
    process.env.LIFF_ADMIN_SECRET ||
    process.env.LINE_ACCESS_TOKEN ||
    'smartedu-dev-secret-change-me'
  );
}

function toBase64Url(input: string | Uint8Array): string {
  const buf = typeof input === 'string' ? Buffer.from(input, 'utf8') : Buffer.from(input);
  return buf
    .toString('base64')
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/g, '');
}

function fromBase64Url(input: string): Buffer {
  const padded = input.replace(/-/g, '+').replace(/_/g, '/');
  const padLen = (4 - (padded.length % 4)) % 4;
  return Buffer.from(padded + '='.repeat(padLen), 'base64');
}

function signAdminToken(userId: string, ttlSeconds = 60 * 60 * 6): string {
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = toBase64Url(JSON.stringify({ sub: userId, role: 'admin', exp }));
  const sigDigest = crypto
    .createHmac('sha256', getAdminTokenSecret())
    .update(payload)
    .digest();
  const sig = toBase64Url(new Uint8Array(sigDigest));
  return `${payload}.${sig}`;
}

export function verifyAdminToken(token?: string): { valid: boolean; userId?: string } {
  if (!token || typeof token !== 'string') return { valid: false };
  const parts = token.split('.');
  if (parts.length !== 2) return { valid: false };
  const [payload, sig] = parts;

  const expectedDigest = crypto
    .createHmac('sha256', getAdminTokenSecret())
    .update(payload)
    .digest();
  const expectedSig = toBase64Url(new Uint8Array(expectedDigest));

  const sigBuf = new Uint8Array(Buffer.from(sig, 'utf8'));
  const expBuf = new Uint8Array(Buffer.from(expectedSig, 'utf8'));
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return { valid: false };
  }

  try {
    const parsed = JSON.parse(fromBase64Url(payload).toString('utf8'));
    if (!parsed?.sub || !ADMIN_LINE_IDS.has(String(parsed.sub))) return { valid: false };
    if (typeof parsed.exp !== 'number' || parsed.exp < Math.floor(Date.now() / 1000)) {
      return { valid: false };
    }
    return { valid: true, userId: String(parsed.sub) };
  } catch {
    return { valid: false };
  }
}

function extractAdminToken(req: VercelRequest): string | undefined {
  const headerToken = req.headers['x-liff-admin-token'];
  if (typeof headerToken === 'string' && headerToken.trim()) {
    return headerToken.trim();
  }
  const bodyToken = (req.body as { adminToken?: string } | undefined)?.adminToken;
  if (typeof bodyToken === 'string' && bodyToken.trim()) {
    return bodyToken.trim();
  }
  return undefined;
}

async function handleVerifyLiffAdmin(req: VercelRequest, res: VercelResponse) {
  const { idToken } = (req.body || {}) as { idToken?: string };
  if (!idToken || typeof idToken !== 'string') {
    return res.status(400).json({ success: false, message: '缺少 LIFF idToken' });
  }

  const clientId = process.env.LINE_LOGIN_CHANNEL_ID;
  if (!clientId) {
    return res.status(500).json({ success: false, message: '缺少 LINE_LOGIN_CHANNEL_ID 環境變數' });
  }

  try {
    const params = new URLSearchParams();
    params.append('id_token', idToken);
    params.append('client_id', clientId);

    const verifyRes = await axios.post(
      'https://api.line.me/oauth2/v2.1/verify',
      params.toString(),
      { headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
    );

    const sub = String(verifyRes.data?.sub || '').trim();
    const aud = String(verifyRes.data?.aud || '').trim();

    if (aud !== clientId) {
      return res.status(401).json({ success: false, message: 'idToken audience 不符' });
    }
    if (!ADMIN_LINE_IDS.has(sub)) {
      return res.status(403).json({ success: false, message: '此 LINE 帳號不在管理員白名單中' });
    }

    const adminToken = signAdminToken(sub);
    return res.status(200).json({
      success: true,
      userId: sub,
      adminToken,
    });
  } catch (error: any) {
    return res.status(401).json({
      success: false,
      message: error?.response?.data?.error_description || error?.message || 'LIFF idToken 驗證失敗',
    });
  }
}

async function linkRichMenuBatch(
  richMenuId: string,
  userIds: string[],
  token: string,
  retries = 2
): Promise<void> {
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      await axios.post(
        'https://api.line.me/v2/bot/richmenu/bulk/link',
        { richMenuId, userIds },
        {
          headers: {
            Authorization: `Bearer ${token}`,
            'Content-Type': 'application/json',
          },
        }
      );
      return;
    } catch (err: any) {
      const status = err?.response?.status;
      if (attempt < retries && (status === 429 || (status >= 500 && status < 600))) {
        await sleep(500 * (attempt + 1));
        continue;
      }
      throw err;
    }
  }
}

async function getBoundUserIds(): Promise<string[]> {
  const studentsSnap = await db.ref('students').once('value');
  const studentsVal = studentsSnap.exists() ? studentsSnap.val() : {};

  const rawIds: string[] = [];
  Object.values(studentsVal).forEach((stu: any) => {
    if (stu && typeof stu === 'object' && stu.lineId) {
      rawIds.push(String(stu.lineId).trim());
    }
  });

  return Array.from(new Set(rawIds.filter(Boolean)));
}

async function applyRichMenuToUsers(richMenuId: string, userIds: string[], token: string): Promise<number> {
  const chunkSize = 500;
  let batches = 0;
  for (let i = 0; i < userIds.length; i += chunkSize) {
    const chunk = userIds.slice(i, i + chunkSize);
    await linkRichMenuBatch(richMenuId, chunk, token);
    batches += 1;
    if (i + chunkSize < userIds.length) {
      await sleep(150);
    }
  }
  return batches;
}

function detectLatestThreeMenus(richmenus: any[]): {
  main?: any;
  social?: any;
  textbook?: any;
} {
  let main: any;
  let social: any;
  let textbook: any;

  for (const menu of richmenus) {
    const label = `${menu?.name || ''} ${menu?.chatBarText || ''}`.trim().toLowerCase();
    if (label.includes('主選單') || label.includes('main')) {
      main = menu;
    }
    if (label.includes('社會') || label.includes('social')) {
      social = menu;
    }
    if (label.includes('課本') || label.includes('textbook')) {
      textbook = menu;
    }
  }

  const usedIds = new Set([main?.richMenuId, social?.richMenuId, textbook?.richMenuId].filter(Boolean));
  const remaining = richmenus.filter((m) => !usedIds.has(m?.richMenuId));

  if (!main && remaining.length > 0) main = remaining.pop();
  if (!social && remaining.length > 0) social = remaining.pop();
  if (!textbook && remaining.length > 0) textbook = remaining.pop();

  return { main, social, textbook };
}

async function handlePreviewRichMenu(req: VercelRequest, res: VercelResponse, token: string) {
  const { richMenuId } = req.body as { richMenuId?: string };
  if (!richMenuId || !richMenuId.trim()) {
    return res.status(400).json({ success: false, message: '請提供 richMenuId' });
  }

  try {
    const cleanId = richMenuId.trim();
    const imgRes = await axios.get(
      `https://api-data.line.me/v2/bot/richmenu/${encodeURIComponent(cleanId)}/content`,
      {
        headers: { Authorization: `Bearer ${token}` },
        responseType: 'arraybuffer',
      }
    );

    const contentType = imgRes.headers['content-type'] || 'image/png';
    const base64 = Buffer.from(imgRes.data).toString('base64');

    return res.status(200).json({
      success: true,
      richMenuId: cleanId,
      dataUrl: `data:${contentType};base64,${base64}`,
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.response?.data?.message || error?.message || '取得圖文選單預覽失敗',
    });
  }
}

async function deliverMessagesToUsers(
  userIds: string[],
  messages: any[],
  token: string
): Promise<{ sentCount: number; failedCount: number; errors: string[] }> {
  const headers = {
    Authorization: `Bearer ${token}`,
    'Content-Type': 'application/json',
  };

  let sentCount = 0;
  let failedCount = 0;
  const errors: string[] = [];

  if (userIds.length <= 100) {
    for (const uid of userIds) {
      try {
        await axios.post(
          'https://api.line.me/v2/bot/message/push',
          { to: uid, messages },
          { headers }
        );
        sentCount += 1;
      } catch (err: any) {
        failedCount += 1;
        errors.push(`${uid}: ${err?.response?.data?.message || err?.message || '發送失敗'}`);
      }
      await sleep(50);
    }
  } else {
    const chunkSize = 500;
    for (let i = 0; i < userIds.length; i += chunkSize) {
      const batch = userIds.slice(i, i + chunkSize);
      try {
        await axios.post(
          'https://api.line.me/v2/bot/message/multicast',
          { to: batch, messages },
          { headers }
        );
        sentCount += batch.length;
      } catch (err: any) {
        failedCount += batch.length;
        errors.push(`批次 ${Math.floor(i / chunkSize) + 1}: ${err?.response?.data?.message || err?.message || '群發失敗'}`);
      }
      if (i + chunkSize < userIds.length) {
        await sleep(150);
      }
    }
  }

  return { sentCount, failedCount, errors };
}

async function handleNotifyMenuUpdated(req: VercelRequest, res: VercelResponse, token: string) {
  const { menuLabel, richMenuId } = req.body as { menuLabel?: string; richMenuId?: string };

  try {
    const uniqueUserIds = await getBoundUserIds();
    if (uniqueUserIds.length === 0) {
      return res.status(400).json({ success: false, message: '目前沒有已綁定 LINE 的學生可推播' });
    }

    const labelText = (menuLabel && menuLabel.trim()) || '圖文選單';
    const noticeText = `🔔 系統通知\n「${labelText}」已更新為最新版本，請重新開啟聊天室查看最新功能選單。`;
    const result = await deliverMessagesToUsers(
      uniqueUserIds,
      [{ type: 'text', text: noticeText }],
      token
    );

    return res.status(200).json({
      success: result.failedCount === 0,
      richMenuId: richMenuId || '',
      targetRecipients: uniqueUserIds.length,
      sentCount: result.sentCount,
      failedCount: result.failedCount,
      errors: result.errors.slice(0, 10),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || '推播選單更新通知失敗',
    });
  }
}

async function handleAutoSyncMenus(res: VercelResponse, token: string) {
  try {
    const listRes = await axios.get('https://api.line.me/v2/bot/richmenu/list', {
      headers: { Authorization: `Bearer ${token}` },
    });

    const richmenus = Array.isArray(listRes.data?.richmenus) ? listRes.data.richmenus : [];
    if (richmenus.length === 0) {
      return res.status(400).json({ success: false, message: 'LINE 帳號中找不到任何圖文選單' });
    }

    const { main, social, textbook } = detectLatestThreeMenus(richmenus);
    const uniqueUserIds = await getBoundUserIds();

    if (uniqueUserIds.length === 0) {
      return res.status(200).json({
        success: true,
        totalUsers: 0,
        detected: {
          main: main?.richMenuId || null,
          social: social?.richMenuId || null,
          textbook: textbook?.richMenuId || null,
        },
        message: '已抓到選單，但目前沒有已綁定 lineId 的學生名單',
      });
    }

    const applied: Array<{ key: string; name: string; richMenuId: string; batches: number }> = [];
    const targets = [
      { key: '社會選單', menu: social },
      { key: '課本選單', menu: textbook },
      { key: '主選單', menu: main },
    ];

    for (const item of targets) {
      if (item.menu?.richMenuId) {
        const batches = await applyRichMenuToUsers(item.menu.richMenuId, uniqueUserIds, token);
        applied.push({
          key: item.key,
          name: item.menu.name || item.menu.chatBarText || item.key,
          richMenuId: item.menu.richMenuId,
          batches,
        });
        await sleep(150);
      }
    }

    return res.status(200).json({
      success: true,
      totalUsers: uniqueUserIds.length,
      applied,
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.response?.data?.message || error?.message || '自動抓取並更新選單失敗',
    });
  }
}

async function handleSyncRichMenu(req: VercelRequest, res: VercelResponse, token: string) {
  const { richMenuId } = req.body as { richMenuId?: string };

  if (!richMenuId || !richMenuId.trim()) {
    return res.status(400).json({ success: false, message: '請提供 richMenuId' });
  }

  try {
    const uniqueUserIds = await getBoundUserIds();
    if (uniqueUserIds.length === 0) {
      return res.status(200).json({
        success: true,
        totalUsers: 0,
        batches: 0,
        message: '目前沒有已綁定 lineId 的學生名單',
      });
    }

    const batches = await applyRichMenuToUsers(richMenuId.trim(), uniqueUserIds, token);

    return res.status(200).json({
      success: true,
      richMenuId: richMenuId.trim(),
      totalUsers: uniqueUserIds.length,
      batches,
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.response?.data?.message || error?.message || '批次更新選單失敗',
    });
  }
}

async function handleSendFlex(req: VercelRequest, res: VercelResponse, token: string) {
  const {
    altText,
    flexContents,
    sendAll,
    groups,
    seats,
  } = req.body as {
    altText?: string;
    flexContents?: any;
    sendAll?: boolean;
    groups?: string[];
    seats?: string[];
  };

  if (!flexContents || typeof flexContents !== 'object') {
    return res.status(400).json({ success: false, message: '請提供有效的 Flex Message contents JSON 物件' });
  }

  try {
    const studentsSnap = await db.ref('students').once('value');
    const studentsVal = studentsSnap.exists() ? studentsSnap.val() : {};

    const targetGroupSet = new Set((groups || []).map((g) => String(g).trim()).filter(Boolean));
    const targetSeatSet = new Set((seats || []).map((s) => String(s).trim()).filter(Boolean));

    const matchedUserIds: string[] = [];
    const matchedSeats: string[] = [];

    Object.entries(studentsVal).forEach(([seat, stu]: [string, any]) => {
      if (!stu || typeof stu !== 'object') return;
      const lineId = stu.lineId ? String(stu.lineId).trim() : '';
      if (!lineId) return;

      const stuGroupsObj = stu.groups && typeof stu.groups === 'object' ? stu.groups : {};
      const inSelectedGroup = Array.from(targetGroupSet).some((g) => stuGroupsObj[g] === true);
      const inSelectedSeat = targetSeatSet.has(String(seat).trim());

      if (sendAll || inSelectedGroup || inSelectedSeat) {
        matchedUserIds.push(lineId);
        matchedSeats.push(String(seat).trim());
      }
    });

    const uniqueUserIds = Array.from(new Set(matchedUserIds));
    if (uniqueUserIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: '找不到符合條件且已綁定 LINE 的收件人',
      });
    }

    const messagePayload = {
      type: 'flex',
      altText: (altText && altText.trim()) || 'SmartEdu 重要通知',
      contents: flexContents,
    };

    const result = await deliverMessagesToUsers(uniqueUserIds, [messagePayload], token);

    return res.status(200).json({
      success: result.failedCount === 0,
      targetRecipients: uniqueUserIds.length,
      matchedSeatsCount: matchedSeats.length,
      sentCount: result.sentCount,
      failedCount: result.failedCount,
      errors: result.errors.slice(0, 10),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || '發送訊息發生錯誤',
    });
  }
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  const { action } = (req.body || {}) as { action?: string };

  if (action === 'verifyLiffAdmin') {
    return handleVerifyLiffAdmin(req, res);
  }

  const token = process.env.LINE_ACCESS_TOKEN;
  if (!token) {
    return res.status(500).json({ success: false, message: '缺少 LINE_ACCESS_TOKEN 環境變數' });
  }

  const adminToken = extractAdminToken(req);
  if (adminToken) {
    const authCheck = verifyAdminToken(adminToken);
    if (!authCheck.valid) {
      return res.status(401).json({ success: false, message: 'LIFF 管理員 Token 無效或已過期' });
    }
  }

  if (action === 'previewRichMenu') {
    return handlePreviewRichMenu(req, res, token);
  }
  if (action === 'notifyMenuUpdated') {
    return handleNotifyMenuUpdated(req, res, token);
  }
  if (action === 'autoSyncMenus') {
    return handleAutoSyncMenus(res, token);
  }
  if (action === 'syncRichMenu') {
    return handleSyncRichMenu(req, res, token);
  }
  if (action === 'sendFlex') {
    return handleSendFlex(req, res, token);
  }

  return res.status(400).json({ success: false, message: '不支援的 action 參數' });
}
