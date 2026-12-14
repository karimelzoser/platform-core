'use client';

import { useState } from 'react';
import { enumLabel } from '../i18n/enums';
import { useTranslations } from '../i18n/client';
import type { MessageKey } from '../i18n/messages';
import { createSalesPipeline } from './actions';

interface StageDraft {
  key: number;
  name: string;
  probabilityBps: number;
  terminalKind: 'OPEN' | 'WON' | 'LOST';
}

// Default stage names are data the person can edit; they start in the
// active language and are submitted as typed.
const initialStageKeys: {
  key: number;
  nameKey: MessageKey;
  probabilityBps: number;
  terminalKind: StageDraft['terminalKind'];
}[] = [
  { key: 1, nameKey: 'sales.stage.qualified', probabilityBps: 2500, terminalKind: 'OPEN' },
  { key: 2, nameKey: 'sales.stage.proposal', probabilityBps: 6000, terminalKind: 'OPEN' },
  { key: 3, nameKey: 'sales.stage.won', probabilityBps: 10000, terminalKind: 'WON' },
  { key: 4, nameKey: 'sales.stage.lost', probabilityBps: 0, terminalKind: 'LOST' },
];

export function PipelineBuilder() {
  const { locale, t } = useTranslations();
  const [stages, setStages] = useState<StageDraft[]>(() =>
    initialStageKeys.map(({ nameKey, ...stage }) => ({ ...stage, name: t(nameKey) })),
  );
  const [nextKey, setNextKey] = useState(5);

  function updateStage(key: number, patch: Partial<StageDraft>) {
    setStages((current) =>
      current.map((stage) => (stage.key === key ? { ...stage, ...patch } : stage)),
    );
  }

  function addStage() {
    setStages((current) => [
      ...current,
      { key: nextKey, name: '', probabilityBps: 5000, terminalKind: 'OPEN' },
    ]);
    setNextKey((value) => value + 1);
  }

  function removeStage(key: number) {
    setStages((current) =>
      current.length > 1 ? current.filter((stage) => stage.key !== key) : current,
    );
  }

  return (
    <form action={createSalesPipeline} className="identity-form">
      <div className="identity-form-grid">
        <div className="identity-field">
          <label htmlFor="sales-pipeline-name">{t('sales.pipelineName')}</label>
          <input
            id="sales-pipeline-name"
            name="name"
            required
            maxLength={200}
            placeholder={t('sales.pipelineNamePlaceholder')}
          />
        </div>
        <div className="identity-field">
          <label htmlFor="sales-pipeline-description">{t('common.description')}</label>
          <input
            id="sales-pipeline-description"
            name="description"
            maxLength={2000}
            placeholder={t('sales.pipelineDescriptionPlaceholder')}
          />
        </div>
      </div>
      <label className="identity-checkbox-row">
        <input name="isDefault" type="checkbox" defaultChecked />
        <span>{t('sales.defaultPipeline')}</span>
      </label>
      <div className="identity-table-wrap">
        <table className="identity-table">
          <thead>
            <tr>
              <th>{t('sales.column.stage')}</th>
              <th>{t('sales.column.probability')}</th>
              <th>{t('sales.column.outcome')}</th>
              <th>{t('common.action')}</th>
            </tr>
          </thead>
          <tbody>
            {stages.map((stage) => (
              <tr key={stage.key}>
                <td data-label={t('sales.column.stage')}>
                  <input
                    aria-label={t('sales.stageNameLabel', { number: stage.key })}
                    name="stageName"
                    required
                    maxLength={120}
                    value={stage.name}
                    onChange={(event) => {
                      updateStage(stage.key, { name: event.target.value });
                    }}
                  />
                </td>
                <td data-label={t('sales.column.probability')}>
                  <input
                    aria-label={t('sales.stageProbabilityLabel', { number: stage.key })}
                    name="stageProbabilityPercent"
                    type="number"
                    min={0}
                    max={100}
                    step={1}
                    required
                    value={stage.probabilityBps / 100}
                    onChange={(event) => {
                      updateStage(stage.key, {
                        probabilityBps: Math.round(Number(event.target.value) * 100),
                      });
                    }}
                  />
                </td>
                <td data-label={t('sales.column.outcome')}>
                  <select
                    aria-label={t('sales.stageOutcomeLabel', { number: stage.key })}
                    name="stageTerminalKind"
                    value={stage.terminalKind}
                    onChange={(event) => {
                      updateStage(stage.key, {
                        terminalKind: event.target.value as StageDraft['terminalKind'],
                      });
                    }}
                  >
                    <option value="OPEN">{enumLabel(locale, 'terminalKind', 'OPEN')}</option>
                    <option value="WON">{enumLabel(locale, 'terminalKind', 'WON')}</option>
                    <option value="LOST">{enumLabel(locale, 'terminalKind', 'LOST')}</option>
                  </select>
                </td>
                <td data-label={t('common.action')}>
                  <button
                    className="ds-button ds-button--secondary"
                    type="button"
                    onClick={() => {
                      removeStage(stage.key);
                    }}
                    disabled={stages.length === 1}
                  >
                    {t('common.remove')}
                  </button>
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <div className="identity-action-row">
        <button
          className="ds-button ds-button--secondary"
          type="button"
          onClick={() => {
            addStage();
          }}
        >
          {t('sales.addStage')}
        </button>
        <button className="ds-button ds-button--primary" type="submit">
          {t('sales.createPipeline')}
        </button>
      </div>
    </form>
  );
}
