import { VercelRequest, VercelResponse } from '@vercel/node';
import axios from 'axios';
import { db } from './firebase';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  const token = process.env.LINE_ACCESS_TOKEN;
  const { richMenuId } = req.body as { richMenuId?: string };

  if (!token) {
    return res.status(500).json({ success: false, message: '缺少 LINE_ACCESS_TOKEN 環境變數' });
  }
  if (!richMenuId || !richMenuId.trim()) {
    return res.status(400).json({ success: false, message: '請提供 richMenuId' });
  }

  try {
    const studentsSnap = await db.ref('students').once('value');
    const studentsVal = studentsSnap.exists() ? studentsSnap.val() : {};

    const rawIds: string[] = [];
    Object.values(studentsVal).forEach((stu: any) => {
      if (stu && typeof stu === 'object' && stu.lineId) {
        rawIds.push(String(stu.lineId).trim());
      }
    });

    const uniqueUserIds = Array.from(new Set(rawIds.filter(Boolean)));
    if (uniqueUserIds.length === 0) {
      return res.status(200).json({
        success: true,
        totalUsers: 0,
        batches: 0,
        message: '目前沒有已綁定 lineId 的學生名單',
      });
    }

    const chunkSize = 500;
    let batches = 0;
    for (let i = 0; i < uniqueUserIds.length; i += chunkSize) {
      const chunk = uniqueUserIds.slice(i, i + chunkSize);
      await linkRichMenuBatch(richMenuId.trim(), chunk, token);
      batches += 1;
      if (i + chunkSize < uniqueUserIds.length) {
        await sleep(150);
      }
    }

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
