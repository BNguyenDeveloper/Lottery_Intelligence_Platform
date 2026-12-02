import { connectDatabase, disconnectDatabase } from '../config/database';
import { evaluateMienBacLast2Prediction } from '../services/prediction-evaluation.service';
import { updateMienBacBayesianLearningWeights } from '../services/prediction-bayesian-learning.service';
import { MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION } from '../services/prediction-learning-weight.service';
import { assertDateString, getVietnamDateString } from '../utils/date';
import { logger } from '../utils/logger';
import { evaluateMienBacTransitionPrediction } from '../services/mien-bac-transition-evaluation.service';
import { updateMienBacTransitionLearning } from '../services/mien-bac-transition-learning.service';

const DEFAULT_OUTPUT_TOP = 5;

function option(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function parsePositiveInteger(name: string, fallback: number): number {
  const value = Number(option(name) ?? fallback);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }

  return value;
}

function parsePositiveNumber(name: string, fallback: number): number {
  const value = Number(option(name) ?? fallback);
  if (!Number.isFinite(value) || value <= 0) {
    throw new Error(`${name} must be a positive number.`);
  }

  return value;
}

async function main(): Promise<void> {
  const date = option('date') ?? process.env.PREDICTION_EVALUATION_DATE ?? getVietnamDateString();
  const historyDays = parsePositiveInteger('history-days', Number(process.env.PREDICTION_HISTORY_DAYS ?? 365));
  const top = parsePositiveInteger('top', Number(process.env.PREDICTION_TOP ?? DEFAULT_OUTPUT_TOP));
  const backtestDays = parsePositiveInteger('backtest-days', Number(process.env.PREDICTION_LEARNING_BACKTEST_DAYS ?? 60));
  const learningRate = parsePositiveNumber('learning-rate', Number(process.env.PREDICTION_LEARNING_RATE ?? 0.25));
  assertDateString(date);

  await connectDatabase();
  const predictionEvaluation = await evaluateMienBacLast2Prediction(
    date,
    MIEN_BAC_LAST2_PREDICTION_SNAPSHOT_VERSION,
    'prediction',
  );

  if (predictionEvaluation) {
    logger.info('Mien Bac standalone Prediction evaluation completed', {
      date,
      hitCount: predictionEvaluation.hitCount,
      hitRate: predictionEvaluation.hitRate,
      top5Hit: predictionEvaluation.top5Hit,
    });
  } else {
    logger.warn('Mien Bac standalone Prediction evaluation skipped', { date });
  }

  const bayesianLearning = await updateMienBacBayesianLearningWeights({
    historyDays,
    backtestDays,
    top,
    learningRate,
  });
  logger.info('Mien Bac post-result Bayesian learning completed', { date, ...bayesianLearning });

  const transitionEvaluation = await evaluateTransitionFailSoft(date);
  if (transitionEvaluation) {
    logger.info('Mien Bac transition residual evaluation completed', transitionEvaluation);
    const transitionLearning = await learnTransitionFailSoft({ historyDays, backtestDays, top, learningRate, evaluationDate: date });
    if (transitionLearning) logger.info('Mien Bac transition residual learning completed', { date, ...transitionLearning });
  }
}

async function evaluateTransitionFailSoft(date: string): ReturnType<typeof evaluateMienBacTransitionPrediction> {
  try {
    return await evaluateMienBacTransitionPrediction(date);
  } catch (error) {
    logger.warn('Mien Bac transition residual evaluation skipped after an isolated failure', {
      date,
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

async function learnTransitionFailSoft(
  options: Parameters<typeof updateMienBacTransitionLearning>[0],
): Promise<Awaited<ReturnType<typeof updateMienBacTransitionLearning>> | undefined> {
  try {
    return await updateMienBacTransitionLearning(options);
  } catch (error) {
    logger.warn('Mien Bac transition residual learning skipped after an isolated failure', {
      error: error instanceof Error ? error.message : String(error),
    });
    return undefined;
  }
}

main()
  .catch((error) => {
    logger.error('Mien Bac post-result learning failed', { error: error instanceof Error ? error.message : String(error) });
    process.exitCode = 1;
  })
  .finally(disconnectDatabase);
