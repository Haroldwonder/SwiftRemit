import { describe, it, expect, vi, beforeEach } from 'vitest';

const {
  insertRunningMock,
  markSuccessMock,
  markFailureMock,
  getDistinctJobNamesMock,
  getLastRunMock,
  getFailureCount24hMock,
  getRecentRunsMock,
  recordJobRunMock,
  recordJobFailureMock,
} = vi.hoisted(() => ({
  insertRunningMock: vi.fn(),
  markSuccessMock: vi.fn(),
  markFailureMock: vi.fn(),
  getDistinctJobNamesMock: vi.fn(),
  getLastRunMock: vi.fn(),
  getFailureCount24hMock: vi.fn(),
  getRecentRunsMock: vi.fn(),
  recordJobRunMock: vi.fn(),
  recordJobFailureMock: vi.fn(),
}));

vi.mock('../repositories/JobRunRepository', () => ({
  insertRunning: insertRunningMock,
  markSuccess: markSuccessMock,
  markFailure: markFailureMock,
  getDistinctJobNames: getDistinctJobNamesMock,
  getLastRun: getLastRunMock,
  getFailureCount24h: getFailureCount24hMock,
  getRecentRuns: getRecentRunsMock,
}));

vi.mock('../metrics', () => ({
  getMetricsService: () => ({
    recordJobRun: recordJobRunMock,
    recordJobFailure: recordJobFailureMock,
  }),
}));

import { runTracked, getJobSummaries } from '../job-tracker';

describe('job-tracker', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    insertRunningMock.mockResolvedValue(42);
    markSuccessMock.mockResolvedValue(undefined);
    markFailureMock.mockResolvedValue(undefined);
  });

  describe('runTracked', () => {
    it('inserts a running row and updates to success', async () => {
      const result = await runTracked('daily-sync', async () => 'ok');

      expect(insertRunningMock).toHaveBeenCalledTimes(1);
      expect(insertRunningMock).toHaveBeenCalledWith('daily-sync');
      expect(markSuccessMock).toHaveBeenCalledTimes(1);
      expect(markSuccessMock).toHaveBeenCalledWith(42);
      expect(markFailureMock).not.toHaveBeenCalled();
      expect(result).toBe('ok');
    });

    it('updates to failure and rethrows on error', async () => {
      const error = new Error('boom');

      await expect(
        runTracked('daily-sync', async () => {
          throw error;
        })
      ).rejects.toBe(error);

      expect(insertRunningMock).toHaveBeenCalledWith('daily-sync');
      expect(markFailureMock).toHaveBeenCalledTimes(1);
      expect(markFailureMock).toHaveBeenCalledWith(42, 'boom');
      expect(markSuccessMock).not.toHaveBeenCalled();
    });

    it('records metrics on success', async () => {
      await runTracked('daily-sync', async () => 'ok');

      expect(recordJobRunMock).toHaveBeenCalledTimes(1);
      expect(recordJobRunMock).toHaveBeenCalledWith('daily-sync');
      expect(recordJobFailureMock).not.toHaveBeenCalled();
    });

    it('records job failure metric on error', async () => {
      await expect(
        runTracked('daily-sync', async () => {
          throw new Error('boom');
        })
      ).rejects.toThrow('boom');

      expect(recordJobFailureMock).toHaveBeenCalledTimes(1);
      expect(recordJobFailureMock).toHaveBeenCalledWith('daily-sync');
      expect(recordJobRunMock).not.toHaveBeenCalled();
    });
  });

  describe('getJobSummaries', () => {
    it('returns per-job summaries', async () => {
      const lastRunAt = new Date('2024-01-02T03:04:05.000Z');
      const recentRuns = [
        { id: 2, job_name: 'daily-sync', status: 'success', started_at: lastRunAt },
        { id: 1, job_name: 'daily-sync', status: 'failure', started_at: new Date('2024-01-01T00:00:00.000Z') },
      ];

      getDistinctJobNamesMock.mockResolvedValue(['daily-sync']);
      getLastRunMock.mockResolvedValue({
        id: 2,
        job_name: 'daily-sync',
        status: 'success',
        started_at: lastRunAt,
      });
      getFailureCount24hMock.mockResolvedValue(1);
      getRecentRunsMock.mockResolvedValue(recentRuns);

      const summaries = await getJobSummaries();

      expect(getDistinctJobNamesMock).toHaveBeenCalledTimes(1);
      expect(getLastRunMock).toHaveBeenCalledWith('daily-sync');
      expect(getFailureCount24hMock).toHaveBeenCalledWith('daily-sync');
      expect(getRecentRunsMock).toHaveBeenCalledWith('daily-sync');

      expect(summaries).toHaveLength(1);
      expect(summaries[0]).toMatchObject({
        job_name: 'daily-sync',
        last_run_at: lastRunAt,
        last_status: 'success',
        failure_count_24h: 1,
        recent_runs: recentRuns,
      });
    });

    it('returns empty array when no jobs have run', async () => {
      getDistinctJobNamesMock.mockResolvedValue([]);

      const summaries = await getJobSummaries();

      expect(summaries).toEqual([]);
      expect(getLastRunMock).not.toHaveBeenCalled();
      expect(getFailureCount24hMock).not.toHaveBeenCalled();
      expect(getRecentRunsMock).not.toHaveBeenCalled();
    });
  });

  describe('MetricsService job metrics', () => {
    it('invokes recordJobRun with the correct job name', async () => {
      await runTracked('metrics-job', async () => undefined);

      expect(recordJobRunMock).toHaveBeenCalledWith('metrics-job');
    });

    it('invokes recordJobFailure with the correct job name', async () => {
      await expect(
        runTracked('metrics-job', async () => {
          throw new Error('fail');
        })
      ).rejects.toThrow('fail');

      expect(recordJobFailureMock).toHaveBeenCalledWith('metrics-job');
    });
  });
});