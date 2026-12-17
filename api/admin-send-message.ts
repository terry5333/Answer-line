import { VercelRequest, VercelResponse } from '@vercel/node';
import axios from 'axios';
import { db } from './firebase';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

export default async function handler(req: VercelRequest, res: VercelResponse) {
  if (req.method !== 'POST') {
    return res.status(405).json({ success: false, message: 'Method Not Allowed' });
  }

  const token = process.env.LINE_ACCESS_TOKEN;
  if (!token) {
    return res.status(500).json({ success: false, message: '缺少 LINE_ACCESS_TOKEN 環境變數' });
  }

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
      altText: (altText && altText.trim()) || 'SmartEdu 推播通知',
      contents: flexContents,
    };

    const headers = {
      Authorization: `Bearer ${token}`,
      'Content-Type': 'application/json',
    };

    let sentCount = 0;
    let failedCount = 0;
    const errors: string[] = [];

    if (uniqueUserIds.length <= 100) {
      for (const uid of uniqueUserIds) {
        try {
          await axios.post(
            'https://api.line.me/v2/bot/message/push',
            { to: uid, messages: [messagePayload] },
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
      for (let i = 0; i < uniqueUserIds.length; i += chunkSize) {
        const batch = uniqueUserIds.slice(i, i + chunkSize);
        try {
          await axios.post(
            'https://api.line.me/v2/bot/message/multicast',
            { to: batch, messages: [messagePayload] },
            { headers }
          );
          sentCount += batch.length;
        } catch (err: any) {
          failedCount += batch.length;
          errors.push(`批次 ${Math.floor(i / chunkSize) + 1}: ${err?.response?.data?.message || err?.message || '群發失敗'}`);
        }
        if (i + chunkSize < uniqueUserIds.length) {
          await sleep(150);
        }
      }
    }

    return res.status(200).json({
      success: failedCount === 0,
      targetRecipients: uniqueUserIds.length,
      matchedSeatsCount: matchedSeats.length,
      sentCount,
      failedCount,
      errors: errors.slice(0, 10),
    });
  } catch (error: any) {
    return res.status(500).json({
      success: false,
      message: error?.message || '發送訊息發生錯誤',
    });
  }
}
