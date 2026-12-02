import { connectDatabase, disconnectDatabase } from '../config/database';
import { LotteryResultMienBacModel } from '../models/LotteryResult';
import { getEmailConfigStatus, sendEmail } from '../services/email.service';
import { predictMienBacNumbers } from '../services/mien-bac-prediction.service';
import { saveMienBacLast2PredictionSnapshot } from '../services/prediction-snapshot.service';
import { MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION } from '../services/prediction-learning-weight.service';
import {
  MIEN_BAC_TRANSITION_FORMULA,
  MIEN_BAC_TRANSITION_MODEL_VERSION,
  MienBacTransitionPredictionRow,
  MienBacTransitionConfig,
  TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD,
  TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD,
  TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD,
  buildMienBacTransitionMultiHitSignal,
  predictMienBacTransitionMatrix,
} from '../services/mien-bac-transition-matrix.service';
import { saveMienBacTransitionSnapshot } from '../services/mien-bac-transition-snapshot.service';
import { getLatestMienBacTransitionConfig } from '../services/mien-bac-transition-learning.service';
import { assertDateString, getVietnamDateString } from '../utils/date';
import { logger } from '../utils/logger';

const DEFAULT_PREDICTION_TOP = 5;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

async function main(): Promise<void> {
  const target = 'last2';
  const configuredTarget = option('target') ?? process.env.PREDICTION_TARGET;
  if (configuredTarget && configuredTarget !== target) throw new Error('XSMB Transition requires last2.');
  const historyDays = Number(option('history-days') ?? process.env.PREDICTION_HISTORY_DAYS ?? 365);
  const top = Number(option('top') ?? process.env.PREDICTION_TOP ?? DEFAULT_PREDICTION_TOP);
  const predictionDate = getVietnamDateString();
  const configuredTargetDate = option('target-date')?.trim() || process.env.PREDICTION_TARGET_DATE?.trim();
  const targetDate = configuredTargetDate || shiftDate(predictionDate, 1);
  assertDateString(targetDate);
  const vietnamTime = new Intl.DateTimeFormat('en-GB', {
    timeZone: 'Asia/Ho_Chi_Minh',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).format(new Date());
  if (targetDate < predictionDate || (targetDate === predictionDate && vietnamTime >= '18:15')) {
    throw new Error(`Cannot publish an XSMB prediction after the draw has started: ${targetDate}`);
  }

  if (!Number.isInteger(historyDays) || historyDays <= 0) {
    throw new Error('history-days must be a positive integer.');
  }

  if (!Number.isInteger(top) || top <= 0) {
    throw new Error('top must be a positive integer.');
  }

  await connectDatabase();
  if (await LotteryResultMienBacModel.exists({ province: 'xsmb', date: { $gte: targetDate } })) {
    throw new Error(`XSMB result history already reaches ${targetDate}; prediction publication is blocked.`);
  }
  const transitionConfig = await getLatestMienBacTransitionConfig();
  const transitionRows = await predictMienBacTransitionMatrix({ historyDays, targetDate, top, config: transitionConfig });
  if (transitionRows.length === 0) throw new Error(`No XSMB Transition prediction rows for ${targetDate}`);

  const rows = await predictMienBacNumbers({ target, targetDate, historyDays, top });
  if (rows.length === 0) throw new Error(`No XSMB base prediction rows for ${targetDate}`);

  await saveMienBacLast2PredictionSnapshot({
    predictionDate,
    targetDate,
    kind: 'prediction',
    modelVersion: MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION,
    rows: rows.map((row) => ({
      rank: row.rank,
      number: row.number,
      predictionScore: row.score,
      trendScore: '-',
      combinedScore: row.score,
      source: 'prediction',
    })),
  });
  await saveMienBacTransitionSnapshot({ predictionDate, targetDate, rows: transitionRows, config: transitionConfig });
  const signal = buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig);
  console.table(transitionRows);
  console.table([signal.experimentalPlayFilter]);

  logger.info('Mien Bac prediction completed', {
    target,
    historyDays,
    top,
    bestNumber: transitionRows[0].number,
    bestScore: transitionRows[0].finalScore,
    predictionDate,
    targetDate,
    transitionRows: transitionRows.length,
  });

  const emailStatus = getEmailConfigStatus();
  if (!emailStatus.configured) {
    logger.warn('Email is not configured. Skipping Mien Bac prediction email.', { missing: emailStatus.missing });
    return;
  }

  const emailTitle = `Dự đoán XSMB hoàn tất. Số xếp hạng cao nhất: ${transitionRows[0].number}`;
  await sendEmail({
    subject: `[LotoAI] Dự đoán XSMB ngày ${targetDate}: ${transitionRows[0].number}`,
    text: buildPredictionEmailText(emailTitle, predictionDate, targetDate, historyDays, transitionRows, transitionConfig),
    html: buildPredictionEmailHtml(emailTitle, predictionDate, targetDate, historyDays, transitionRows, transitionConfig),
  });
  logger.info('Mien Bac prediction email sent successfully.');
}

const TRANSITION_EMAIL_LABELS = {
  'STRONG': 'Mạnh',
  'FAIR': 'Khá',
  'NORMAL': 'Bình thường',
  'QUALIFIES': 'Đạt',
  'WATCH': 'Theo dõi',
  'SKIP': 'Bỏ qua',
  'PLAY': 'Đạt điều kiện',
  'Enabled': 'Đang bật',
  'Disabled (lambda=0)': 'Đã tắt (lambda=0)',
} as const;

function describeTransitionSignal(
  signal: ReturnType<typeof buildMienBacTransitionMultiHitSignal> | undefined,
  lambda: number,
): string {
  if (!signal) return '';
  if (lambda === 0) return 'Ma trận chuyển tiếp đang tắt nên phần dư không ảnh hưởng đến điểm cuối.';
  if (signal.level === 'STRONG') return 'Tín hiệu mạnh. Cả ba điều kiện tham khảo đều đạt.';
  if (signal.level === 'FAIR') return 'Tín hiệu khá. Hai điều kiện tham khảo đạt.';
  return 'Tín hiệu bình thường. Có ít hơn hai điều kiện tham khảo đạt.';
}

function buildPredictionEmailText(
  emailTitle: string,
  predictionDate: string,
  targetDate: string,
  historyDays: number,
  transitionRows: MienBacTransitionPredictionRow[],
  transitionConfig: MienBacTransitionConfig,
): string {
  const transitionMultiHitSignal = transitionRows.length > 0
    ? buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig)
    : undefined;
  const header = [
    emailTitle,
    `Ngày lập dự đoán: ${predictionDate}`,
    `Ngày mở thưởng: ${targetDate}`,
    `Loại dự đoán: Hai số cuối`,
    `Số ngày lịch sử: ${historyDays}`,
    '',
  ];
  const transitionBody = transitionRows.length > 0
    ? [
        '',
        'Dự đoán chính — Ma trận chuyển tiếp',
        `Phiên bản mô hình: ${MIEN_BAC_TRANSITION_MODEL_VERSION}`,
        `Công thức: ${MIEN_BAC_TRANSITION_FORMULA}`,
        `Cấu hình: alpha=${transitionConfig.priorStrength} | Số cạnh tối đa: ${transitionConfig.topEdges} | Độ trễ: ${transitionConfig.lags.join(',')} | Trọng số độ trễ: ${transitionConfig.lagWeights.join(',')} | lambda=${transitionConfig.lambda}`,
        'Mô hình dùng V4 làm điểm nền và học hệ số chuyển tiếp từ kết quả đã chấm.',
        ...transitionRows.map((row) => `#${row.rank} | Số: ${row.number} | Số kỳ chưa xuất hiện: ${row.drawsSinceLastSeen} | Điểm cuối: ${row.finalScore} | Điểm cơ sở: ${row.baseScore} | Điểm Z cơ sở: ${row.baseZScore} | Phần dư chuyển tiếp: ${row.transitionResidual} | Điểm Z chuyển tiếp: ${row.transitionZScore} | Số cạnh hỗ trợ: ${row.supportingEdges} | Số kỳ lịch sử: ${row.historyDraws}`),
        '',
        'Tín hiệu trúng từ 2 số — Thử nghiệm, chỉ để tham khảo',
        `Mức tín hiệu: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.level ?? 'NORMAL']}`,
        `Trạng thái bộ lọc: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.filterStatus ?? 'SKIP']}`,
        `Số điều kiện đạt: ${transitionMultiHitSignal?.conditionsPassed}/3`,
        `Chênh lệch hạng 1 và 5: ${transitionMultiHitSignal?.top1Top5Spread} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})`,
        `Chênh lệch hạng 1 và 2: ${transitionMultiHitSignal?.top1Top2Gap} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})`,
        `Điểm Z chuyển tiếp trung bình: ${transitionMultiHitSignal?.averageTransitionZ} (ngưỡng tham khảo > ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})`,
        `Đóng góp của ma trận: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.transitionContribution ?? 'Disabled (lambda=0)']}`,
        describeTransitionSignal(transitionMultiHitSignal, transitionConfig.lambda),
        'Tín hiệu thử nghiệm này không bảo đảm trúng từ 2 số.',
        '',
        'Bộ lọc chọn kỳ — Thử nghiệm, chỉ để tham khảo',
        `Trạng thái chọn kỳ: ${TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.experimentalPlayFilter.status ?? 'SKIP']}`,
        `Chênh lệch hạng 1 và 5 đạt ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.spreadPassed ? 'Có' : 'Không'} (> ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})`,
        `Chênh lệch hạng 1 và 2 đạt ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.gapPassed ? 'Có' : 'Không'} (> ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})`,
        `Điểm Z chuyển tiếp trung bình trong ngưỡng: ${transitionMultiHitSignal?.experimentalPlayFilter.transitionZNotOverheated ? 'Có' : 'Không'} (<= ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})`,
        transitionMultiHitSignal?.experimentalPlayFilter.status === 'PLAY' ? 'Kỳ này đạt cả ba điều kiện của bộ lọc.' : 'Kỳ này chưa đạt đủ ba điều kiện của bộ lọc.',
        'Bộ lọc thử nghiệm dùng dữ liệu lịch sử và không bảo đảm trúng.',
      ]
    : [];

  return [
    ...header,
    ...transitionBody,
  ].join('\n');
}

function buildPredictionEmailHtml(
  emailTitle: string,
  predictionDate: string,
  targetDate: string,
  historyDays: number,
  transitionRows: MienBacTransitionPredictionRow[],
  transitionConfig: MienBacTransitionConfig,
): string {
  const transitionMultiHitSignal = transitionRows.length > 0
    ? buildMienBacTransitionMultiHitSignal(transitionRows, transitionConfig)
    : undefined;
  const transitionSection = transitionRows.length > 0
    ? `<h3>Dự đoán chính — Ma trận chuyển tiếp</h3>
    <p><strong>Phiên bản mô hình:</strong> ${escapeHtml(MIEN_BAC_TRANSITION_MODEL_VERSION)}<br>
    <strong>Công thức:</strong> ${escapeHtml(MIEN_BAC_TRANSITION_FORMULA)}<br>
    <strong>Cấu hình:</strong> alpha=${transitionConfig.priorStrength}, Số cạnh tối đa: ${transitionConfig.topEdges}, Độ trễ: ${transitionConfig.lags.join(',')}, Trọng số độ trễ: ${transitionConfig.lagWeights.join(',')}, lambda=${transitionConfig.lambda}<br>
    Mô hình dùng V4 làm điểm nền và học hệ số chuyển tiếp từ kết quả đã chấm.</p>
    <table border="1" cellpadding="6" cellspacing="0">
      <thead><tr><th>Hạng</th><th>Số</th><th>Số kỳ chưa xuất hiện</th><th>Điểm cuối</th><th>Điểm cơ sở</th><th>Điểm Z cơ sở</th><th>Phần dư chuyển tiếp</th><th>Điểm Z chuyển tiếp</th><th>Số cạnh hỗ trợ</th><th>Số kỳ lịch sử</th></tr></thead>
      <tbody>${transitionRows.map((row) => `<tr><td>${row.rank}</td><td><strong>${escapeHtml(row.number)}</strong></td><td>${row.drawsSinceLastSeen}</td><td>${escapeHtml(row.finalScore)}</td><td>${escapeHtml(row.baseScore)}</td><td>${escapeHtml(row.baseZScore)}</td><td>${escapeHtml(row.transitionResidual)}</td><td>${escapeHtml(row.transitionZScore)}</td><td>${row.supportingEdges}</td><td>${row.historyDraws}</td></tr>`).join('')}</tbody>
    </table>
    <h4>Tín hiệu trúng từ 2 số — Thử nghiệm, chỉ để tham khảo</h4>
    <p><strong>Mức tín hiệu:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.level ?? 'NORMAL'])}<br>
    <strong>Trạng thái bộ lọc:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.filterStatus ?? 'SKIP'])}<br>
    <strong>Số điều kiện đạt:</strong> ${transitionMultiHitSignal?.conditionsPassed ?? 0}/3<br>
    <strong>Chênh lệch hạng 1 và 5:</strong> ${escapeHtml(transitionMultiHitSignal?.top1Top5Spread ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})<br>
    <strong>Chênh lệch hạng 1 và 2:</strong> ${escapeHtml(transitionMultiHitSignal?.top1Top2Gap ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})<br>
    <strong>Điểm Z chuyển tiếp trung bình:</strong> ${escapeHtml(transitionMultiHitSignal?.averageTransitionZ ?? '0.000000')} (ngưỡng tham khảo &gt; ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})<br>
    <strong>Đóng góp của ma trận:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.transitionContribution ?? 'Disabled (lambda=0)'])}<br>
    ${escapeHtml(describeTransitionSignal(transitionMultiHitSignal, transitionConfig.lambda))}<br>
    Tín hiệu thử nghiệm này không bảo đảm trúng từ 2 số.</p>
    <h4>Bộ lọc chọn kỳ — Thử nghiệm, chỉ để tham khảo</h4>
    <p><strong>Trạng thái chọn kỳ:</strong> ${escapeHtml(TRANSITION_EMAIL_LABELS[transitionMultiHitSignal?.experimentalPlayFilter.status ?? 'SKIP'])}<br>
    <strong>Chênh lệch hạng 1 và 5 đạt ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.spreadPassed ? 'Có' : 'Không'} (ngưỡng &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP5_THRESHOLD})<br>
    <strong>Chênh lệch hạng 1 và 2 đạt ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.gapPassed ? 'Có' : 'Không'} (ngưỡng &gt; ${TRANSITION_MULTI_HIT_TOP1_TOP2_THRESHOLD})<br>
    <strong>Điểm Z chuyển tiếp trung bình trong ngưỡng:</strong> ${transitionMultiHitSignal?.experimentalPlayFilter.transitionZNotOverheated ? 'Có' : 'Không'} (ngưỡng &lt;= ${TRANSITION_MULTI_HIT_AVERAGE_Z_THRESHOLD})<br>
    ${escapeHtml(transitionMultiHitSignal?.experimentalPlayFilter.status === 'PLAY' ? 'Kỳ này đạt cả ba điều kiện của bộ lọc.' : 'Kỳ này chưa đạt đủ ba điều kiện của bộ lọc.')}<br>
    Bộ lọc thử nghiệm dùng dữ liệu lịch sử và không bảo đảm trúng.</p>`
    : '';

  return `<!doctype html>
<html lang="vi">
  <body>
    <h2>${escapeHtml(emailTitle)}</h2>
    <p><strong>Ngày lập dự đoán:</strong> ${escapeHtml(predictionDate)}<br>
    <strong>Ngày mở thưởng:</strong> ${escapeHtml(targetDate)}<br>
    <strong>Loại dự đoán:</strong> Hai số cuối<br>
    <strong>Số ngày lịch sử:</strong> ${historyDays}</p>
    ${transitionSection}
  </body>
</html>`;
}

function escapeHtml(value: string): string {
  return value.replace(/[&<>"']/g, (char) => {
    const entities: Record<string, string> = {
      '&': '&amp;',
      '<': '&lt;',
      '>': '&gt;',
      '"': '&quot;',
      "'": '&#39;',
    };
    return entities[char];
  });
}

function shiftDate(date: string, days: number): string {
  const value = new Date(`${date}T00:00:00.000Z`);
  value.setUTCDate(value.getUTCDate() + days);
  return value.toISOString().slice(0, 10);
}

main()
  .catch((error) => {
    logger.error('Mien Bac prediction failed', { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  })
  .finally(disconnectDatabase);
