/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { describe, it, expect } from 'vitest';
import { normalizeLanguageCode, DEFAULT_LANGUAGE, SUPPORTED_LANGUAGES } from '@/common/config/i18n';
import { rememberedApprovalLabel, type ApprovalScope } from '@/common/chat/approval/approvalTypes';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { createInstance } from 'i18next';
import nativeFixtures from '../../fixtures/native-permission-presentation.json';

describe('i18n', () => {
  it.each(SUPPORTED_LANGUAGES)(
    'resolves actual Core presentation and scope labels in %s without fallback',
    async (locale) => {
      const root = path.resolve('packages/desktop/src/renderer/services/i18n/locales', locale);
      const messages = JSON.parse(readFileSync(path.join(root, 'messages.json'), 'utf8'));
      const settings = JSON.parse(readFileSync(path.join(root, 'settings.json'), 'utf8'));
      const translator = createInstance();
      await translator.init({
        lng: locale,
        fallbackLng: false,
        resources: { [locale]: { translation: { messages, settings } } },
        interpolation: { escapeValue: false },
      });
      for (const card of Object.values(nativeFixtures)) {
        const shown = card.presentation;
        const title = translator.t(shown.title_key, shown.title_params);
        expect(title).not.toBe(shown.title_key);
        expect(title).toContain(shown.title_params.target);
        expect(translator.t(`messages.permissionOperation.${shown.operation}`)).not.toContain('messages.');
        expect(translator.t(shown.detail_label_key)).not.toBe(shown.detail_label_key);
        for (const option of card.options) {
          const label = translator.t(option.label, option.params ?? {});
          expect(label).not.toBe(option.label);
          expect(label).not.toContain('{{');
          if ('approval_scope' in option) {
            const scope = rememberedApprovalLabel(option.approval_scope as ApprovalScope);
            const scopeLabel = translator.t(scope.key, scope.params ?? {});
            expect(scopeLabel).not.toBe(scope.key);
            expect(scopeLabel).not.toContain('{{');
            expect(scopeLabel).not.toBe(label);
          }
        }
      }
      expect(translator.t('messages.permissionRequiresNamedCliInteraction', { agentName: 'Claude Code' })).toContain(
        'Claude Code'
      );
      if (locale === 'zh-CN') {
        expect(settings.rememberedApprovals.description).toBe(
          '在授权提示中选择「始终允许」后会记在这里，对所有对话生效。移除后立即失效，下次会重新询问。'
        );
        expect(settings.rememberedApprovals.empty).toBe(
          '还没有记住的授权。在授权提示中选择「始终允许」后会显示在这里。'
        );
        expect(messages.permissionPersistenceUnavailable).toBe('这类操作暂不支持「始终允许」，每次都需要确认。');
      }
    }
  );
  describe('normalizeLanguageCode', () => {
    it('passes through exact supported tags', () => {
      expect(normalizeLanguageCode('en-US')).toBe('en-US');
      expect(normalizeLanguageCode('zh-CN')).toBe('zh-CN');
      expect(normalizeLanguageCode('de-DE')).toBe('de-DE');
      expect(normalizeLanguageCode('fa-IR')).toBe('fa-IR');
    });

    it('normalizes underscores to hyphens', () => {
      expect(normalizeLanguageCode('de_DE')).toBe('de-DE');
      expect(normalizeLanguageCode('fa_IR')).toBe('fa-IR');
      expect(normalizeLanguageCode('pt_BR')).toBe('pt-BR');
    });

    it('resolves base language codes to their supported region', () => {
      expect(normalizeLanguageCode('zh')).toBe('zh-CN');
    });

    it('maps Traditional-script regions and Hant tags to zh-TW, not Simplified', () => {
      expect(normalizeLanguageCode('zh-HK')).toBe('zh-TW');
      expect(normalizeLanguageCode('zh-MO')).toBe('zh-TW');
      expect(normalizeLanguageCode('zh_HK')).toBe('zh-TW');
      expect(normalizeLanguageCode('zh-Hant')).toBe('zh-TW');
      expect(normalizeLanguageCode('zh-Hant-HK')).toBe('zh-TW');
      expect(normalizeLanguageCode('zh-Hans-SG')).toBe('zh-CN');
      expect(normalizeLanguageCode('zh-SG')).toBe('zh-CN');
      expect(normalizeLanguageCode('ja')).toBe('ja-JP');
      expect(normalizeLanguageCode('ko')).toBe('ko-KR');
      expect(normalizeLanguageCode('tr')).toBe('tr-TR');
      expect(normalizeLanguageCode('ru')).toBe('ru-RU');
      expect(normalizeLanguageCode('uk')).toBe('uk-UA');
      expect(normalizeLanguageCode('pt')).toBe('pt-BR');
      expect(normalizeLanguageCode('de')).toBe('de-DE');
      expect(normalizeLanguageCode('es')).toBe('es-ES');
      expect(normalizeLanguageCode('fr')).toBe('fr-FR');
      expect(normalizeLanguageCode('fa')).toBe('fa-IR');
    });

    it('resolves German regional variants to de-DE', () => {
      expect(normalizeLanguageCode('de-AT')).toBe('de-DE');
      expect(normalizeLanguageCode('de-CH')).toBe('de-DE');
    });

    it('falls back to the default language for unsupported codes', () => {
      expect(normalizeLanguageCode('it')).toBe(DEFAULT_LANGUAGE);
      expect(normalizeLanguageCode('')).toBe(DEFAULT_LANGUAGE);
    });
  });
});

const toolKeys = [
  'viewSteps',
  'input',
  'output',
  'loading',
  'loadFailed',
  'openh3Tool',
  'pending',
  'inProgress',
  'completed',
  'failed',
  'cancelled',
  'fileEdit',
  'fileRead',
  'shellCommand',
  'unknownFile',
  'toolCallId',
];
const staticKeys = [
  ...toolKeys.map((key) => `conversation.toolLabels.${key}`),
  'conversation.workspace.search.empty',
  'conversation.commandQueue.pausedAfterFailure',
  'preview.sideBySide',
  'preview.fallbackTitles.markdown',
  'preview.fallbackTitles.diff',
  'preview.fallbackTitles.image',
  'preview.video.h3Attention',
  'preview.video.h3MediaFilter',
  'preview.video.h3ReferenceImage',
  'preview.video.h3ReferenceVideo',
  'preview.video.h3ReferenceAudio',
  'preview.video.h3Output',
  'common.operationFailed',
  'settings.agents',
  'settings.appDescription',
  'messages.confirmation.no',
];

describe('tool and preview copy', () => {
  it.each(SUPPORTED_LANGUAGES)(
    'resolves all changed labels in %s without fallback or escaped interpolation',
    async (locale) => {
      const resources = Object.fromEntries(
        ['conversation', 'preview', 'common', 'settings', 'messages'].map((module) => [
          module,
          JSON.parse(
            readFileSync(
              path.resolve('packages/desktop/src/renderer/services/i18n/locales', locale, `${module}.json`),
              'utf8'
            )
          ),
        ])
      );
      const translator = createInstance();
      await translator.init({
        lng: locale,
        fallbackLng: false,
        resources: { [locale]: { translation: resources } },
        interpolation: { escapeValue: false },
      });
      for (const key of staticKeys) {
        expect(translator.t(key), key).not.toBe(key);
        expect(translator.t(key), key).not.toContain('{{');
      }
      expect(translator.t('conversation.h3Activity.durationSeconds', { seconds: '4.46' })).toContain('4.46');
      const elapsed = translator.t('conversation.h3Activity.elapsedTime', { minutes: 1, seconds: 5 });
      expect(elapsed).toContain('1');
      expect(elapsed).toContain('5');
      expect(elapsed).not.toContain('{{');
      expect(translator.t('common.fileCount', { count: 2 })).toContain('2');
      expect(translator.t('preview.video.h3CompareOutput', { label: '<draft & source>' })).toContain(
        '<draft & source>'
      );
      expect(translator.t('messages.confirmation.no')).toContain('Esc');
      if (locale === 'zh-CN') {
        expect(translator.t('settings.agents')).toBe('智能体');
        expect(translator.t('settings.appDescription')).toBe('一个桌面，让 AI Agent 真正协作。');
        expect(translator.t('conversation.h3Activity.durationSeconds', { seconds: '4.46' })).toBe('4.46 秒');
        expect(elapsed).toBe('1 分 5 秒');
      }
    }
  );
});

const require = createRequire(import.meta.url);

describe('user-facing copy guard', () => {
  it('detects visible text, literal accessibility labels, and toast messages without flagging translated or technical content', () => {
    const { findHardcodedUiCopy } = require('../../../scripts/check-i18n.js');
    const findings = findHardcodedUiCopy(
      'fixture.tsx',
      `
        const details = 'openh3_h3_generate_video';
        const icon = <img alt='Generated image' aria-label={'Download image'} title={t('preview.title')} />;
        const ui = <div>View Steps <span>Input</span><span>{t('common.loading')}</span></div>;
        Message.warning('Operation failed');
        console.error('Technical log');
        const brand = <img alt='OpenH3' />;
        const code = <pre>{details}</pre>;
      `
    );
    expect(findings.map((item: { text: string }) => item.text)).toEqual([
      'Generated image',
      'Download image',
      'View Steps',
      'Input',
      'Operation failed',
    ]);
  });
});
