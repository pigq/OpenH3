import { useContentCatalog } from '@/renderer/components/ContentCatalog/useContentCatalog';
import { captureTemplateSnapshot } from '@/common/contentCatalog/snapshot';
import { setGuidTemplateSnapshot } from './hooks/useGuidDraft';
/**
 * @license
 * Copyright 2025 AionUi (aionui.com)
 * SPDX-License-Identifier: Apache-2.0
 */

import { ipcBridge } from '@/common';
import { buildGuidSlashCommands } from '@/common/chat/slash/guidSlashCommands';
import type { SlashCommandItem } from '@/common/chat/slash/types';
import type { IMcpServer, TProviderWithModel } from '@/common/config/storage';
import { resolveLocaleKey } from '@/common/utils';
import type { AssistantDetail } from '@/common/types/agent/assistantTypes';

import { useInputFocusRing } from '@/renderer/hooks/chat/useInputFocusRing';
import { ManagedImageNotice } from '@/renderer/components/chat/SendBox/ManagedImageNotice';
import { appendPromptToDraft } from '@/renderer/hooks/chat/useSendBoxDraft';
import CreationTemplates from './components/CreationTemplates';
import CreationControls from './Creation/CreationControls';
import { useCreationModels } from './Creation/useCreationModels';
import { useModelCenterEntry } from './Creation/useModelCenterEntry';
import type { ModelCenterEntry } from './Creation/modelCenterEntry';
import ComfyModelCards from './components/ComfyModelCards';
import {
  comfyFamilyDetails,
  readComfyDraftIntent,
  writeComfyDraftIntent,
  type ComfyDraftIntent,
} from './Creation/comfyDraft';
import { getFuzzyMatchIndices, useSlashCommandController } from '@/renderer/hooks/chat/useSlashCommandController';
import { openExternalUrl } from '@/renderer/utils/platform';
import SlashCommandMenu, { type SlashCommandMenuItem } from '@/renderer/components/chat/SlashCommandMenu';
import AssistantSelectionArea from './components/AssistantSelectionArea';
import GuidActionRow from './components/GuidActionRow';
import GuidInputCard from './components/GuidInputCard';
import GuidModelSelector from './components/GuidModelSelector';
import QuickActionButtons from './components/QuickActionButtons';
import FeedbackReportModal from '@/renderer/components/settings/SettingsModal/contents/FeedbackReportModal';
import { useGuidAssistantSelection } from './hooks/useGuidAssistantSelection';
import { useGuidInput } from './hooks/useGuidInput';
import { useGuidModelSelection } from './hooks/useGuidModelSelection';
import { useGuidSend } from './hooks/useGuidSend';
import { useTypewriterPlaceholder } from './hooks/useTypewriterPlaceholder';
import { useCreativePrompts } from './hooks/useCreativePrompts';
import { ensureBackendMcpCatalog } from '@/renderer/hooks/mcp/catalog';
import { resolveGuidAssistantDefaults } from './utils/assistantDefaults';
import SpeechInputButton from '@/renderer/components/chat/SpeechInputButton';
import { chatFileRefPath, uploadFileRef } from '@/common/types/chatFile';
import { useOpenFileSelector } from '@/renderer/hooks/file/useOpenFileSelector';
import { appendSpeechTranscript } from '@/renderer/hooks/system/useSpeechInput';
import { useLiveTranscriptInsertion } from '@/renderer/hooks/system/useLiveTranscriptInsertion';
import { useAddEventListener } from '@/renderer/utils/emitter';
import { ArrowRightUp, Refresh } from '@icon-park/react';
import { Button, ConfigProvider } from '@arco-design/web-react';
import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { useLocation, useNavigate } from 'react-router-dom';
import useSWR from 'swr';
import styles from './index.module.css';

type GuidNavigationState = {
  modelCenterEntry?: ModelCenterEntry;
  resetAssistant?: boolean;
  selectedAssistantId?: string;
  prefillPrompt?: string;
  prefillFiles?: string[];
  preservePrefillDraft?: boolean;
  focusPrefill?: boolean;
  workspace?: string;
  [key: string]: unknown;
};

const GuidPage: React.FC = () => {
  const { t, i18n } = useTranslation();
  const navigate = useNavigate();
  const location = useLocation();
  const isAiCreationPage = location.pathname === '/ai-creation';
  const content = useContentCatalog(isAiCreationPage);
  const [templateFocusKey, setTemplateFocusKey] = useState<string>();
  const [creationIntent, setCreationIntentState] = useState<ComfyDraftIntent>(readComfyDraftIntent);
  const setCreationIntent = useCallback((intent?: ComfyDraftIntent) => {
    setCreationIntentState(writeComfyDraftIntent(intent));
  }, []);
  const guidContainerRef = useRef<HTMLDivElement>(null);
  const { activeBorderColor, inactiveBorderColor, activeShadow } = useInputFocusRing();

  const localeKey = resolveLocaleKey(i18n.language);
  const [showFeedbackModal, setShowFeedbackModal] = useState(false);

  // Open external link
  const openLink = useCallback(async (url: string) => {
    try {
      await openExternalUrl(url);
    } catch (error) {
      console.error('Failed to open external link:', error);
    }
  }, []);

  // --- Skills state ---
  // Skill metadata comes from the database-backed catalog. Built-in auto-inject
  // skills default checked; the rest are opt-in per conversation or pre-checked
  // by assistant defaults.
  const [allSkills, setAllSkills] = useState<
    Array<{ name: string; description: string; isAuto: boolean; source: 'builtin' | 'custom' | 'cron' | 'extension' }>
  >([]);
  const [guidDisabledBuiltinSkills, setGuidDisabledBuiltinSkills] = useState<string[] | undefined>(undefined);
  const [guidEnabledSkills, setGuidEnabledSkills] = useState<string[] | undefined>(undefined);
  const [availableMcpServers, setAvailableMcpServers] = useState<IMcpServer[]>([]);
  const [guidSelectedMcpServerIds, setGuidSelectedMcpServerIds] = useState<string[] | undefined>(undefined);
  const [toggledMcpIds, setToggledMcpIds] = useState<ReadonlySet<string>>(() => new Set());

  const refreshSkills = useCallback(() => {
    void ipcBridge.fs.listAvailableSkills
      .invoke()
      .then((availableSkills) => {
        setAllSkills(
          availableSkills.map((s) => ({
            name: s.name,
            description: s.description,
            isAuto: s.source === 'builtin' && s.is_auto_inject,
            source: s.source,
          }))
        );
      })
      .catch(() => setAllSkills([]));
  }, []);

  useEffect(refreshSkills, [refreshSkills]);
  useAddEventListener('skills.catalog.refresh', refreshSkills, [refreshSkills]);

  useEffect(() => {
    void ensureBackendMcpCatalog()
      .then(({ allServers }) => {
        setAvailableMcpServers(allServers);
      })
      .catch((error) => {
        console.error('[GuidPage] Failed to load MCP catalog:', error);
        setAvailableMcpServers([]);
      });
  }, []);

  const handleToggleSkill = useCallback((skillName: string, isAuto: boolean) => {
    if (isAuto) {
      setGuidDisabledBuiltinSkills((prev) => {
        const list = prev ?? [];
        return list.includes(skillName) ? list.filter((s) => s !== skillName) : [...list, skillName];
      });
    } else {
      setGuidEnabledSkills((prev) => {
        const list = prev ?? [];
        return list.includes(skillName) ? list.filter((s) => s !== skillName) : [...list, skillName];
      });
    }
  }, []);

  const handleToggleMcpServer = useCallback((serverId: string) => {
    setToggledMcpIds((prior) => new Set(prior).add(serverId));
    setGuidSelectedMcpServerIds((prev) => {
      const current = prev ?? [];
      return current.includes(serverId) ? current.filter((id) => id !== serverId) : [...current, serverId];
    });
  }, []);

  // --- Hooks ---
  // Only aionrs uses this provider-based model picker now (Gemini runs as a
  // regular ACP backend with its own model selector).
  const modelSelection = useGuidModelSelection('aionrs');
  const creation = useCreationModels(isAiCreationPage);

  const navState = location.state as GuidNavigationState | null;
  const resetAssistantRequested = navState?.resetAssistant === true;
  const preselectAssistantId = navState?.selectedAssistantId;
  const agentSelection = useGuidAssistantSelection({
    resetAssistant: resetAssistantRequested,
    preselectAssistantId,
    locationKey: location.key,
  });

  const guidInput = useGuidInput({
    locationState: location.state as { workspace?: string } | null,
  });
  // The `/open` builtin + attach picker browse the backend machine's filesystem
  // (native dialog / server-fs) → `local` refs, not uploads.
  const { onSlashBuiltinCommand } = useOpenFileSelector({
    onFilesSelected: guidInput.handleFilesPicked,
  });
  // Display/remove lanes stay path-based; the ref kind is carried only by the
  // send path (useGuidSend).
  const displayFilePaths = useMemo(() => guidInput.files.map(chatFileRefPath), [guidInput.files]);

  const resetMentionOpen = useCallback<React.Dispatch<React.SetStateAction<boolean>>>(() => {}, []);
  const resetMentionQuery = useCallback<React.Dispatch<React.SetStateAction<string | null>>>(() => {}, []);
  const resetMentionActiveIndex = useCallback<React.Dispatch<React.SetStateAction<number>>>(() => {}, []);

  const selectedAssistantId = agentSelection.selectedAssistantId;
  const hasSelectedAssistant = selectedAssistantId !== null;
  const { data: selectedAssistantDetail } = useSWR(
    selectedAssistantId ? `guid.assistant.detail.${selectedAssistantId}.${localeKey}` : null,
    async (): Promise<AssistantDetail | null> =>
      ipcBridge.assistants.get
        .invoke({ id: selectedAssistantId!, locale: localeKey })
        .catch((_error: unknown): AssistantDetail | null => null)
  );
  const resolvedAssistantDefaults = useMemo(
    () =>
      resolveGuidAssistantDefaults(
        selectedAssistantDetail,
        availableMcpServers,
        agentSelection.currentAgentModeOptions
      ),
    [selectedAssistantDetail, availableMcpServers, agentSelection.currentAgentModeOptions]
  );
  const selectedSkillNames = useMemo(() => {
    const disabledBuiltinSkillSet = new Set(
      guidDisabledBuiltinSkills ?? resolvedAssistantDefaults.disabledBuiltinSkillIds
    );
    const enabledSkillSet = new Set(guidEnabledSkills ?? resolvedAssistantDefaults.skillIds);

    return allSkills
      .filter((skill) => (skill.isAuto ? !disabledBuiltinSkillSet.has(skill.name) : enabledSkillSet.has(skill.name)))
      .map((skill) => skill.name);
  }, [
    allSkills,
    guidDisabledBuiltinSkills,
    guidEnabledSkills,
    resolvedAssistantDefaults.disabledBuiltinSkillIds,
    resolvedAssistantDefaults.skillIds,
  ]);
  const skillDescriptionByName = useMemo(
    () => new Map(allSkills.map((skill) => [skill.name, skill.description])),
    [allSkills]
  );
  const guidBuiltinSlashCommands = useMemo<SlashCommandItem[]>(
    () => [
      {
        name: 'open',
        description: t('conversation.workspace.addFile', { defaultValue: 'Add File' }),
        kind: 'builtin',
        source: 'builtin',
      },
    ],
    [t]
  );
  const guidSlashCommands = useMemo(
    () =>
      buildGuidSlashCommands({
        builtinCommands: guidBuiltinSlashCommands,
        agentCommands: agentSelection.currentAgentAvailableCommands,
        selectedSkills: selectedSkillNames,
        descriptionByName: skillDescriptionByName,
        skillFallbackDescription: t('conversation.skills.slashHint', { defaultValue: 'Skill' }),
      }),
    [
      agentSelection.currentAgentAvailableCommands,
      guidBuiltinSlashCommands,
      selectedSkillNames,
      skillDescriptionByName,
      t,
    ]
  );
  const slashController = useSlashCommandController({
    input: guidInput.input,
    commands: guidSlashCommands,
    onExecuteBuiltin: (name) => {
      onSlashBuiltinCommand(name);
      guidInput.setInput('');
    },
    onSelectTemplate: (name) => {
      guidInput.setInput(`/${name} `);
    },
  });
  const slashMenuItems = useMemo<SlashCommandMenuItem[]>(
    () =>
      slashController.filteredCommands.map((command) => ({
        key: command.name,
        label: `/${command.name}`,
        description: command.description,
        badge: command.hint,
        highlightIndices: slashController.query
          ? getFuzzyMatchIndices(command.name, slashController.query)?.map((index) => index + 1)
          : undefined,
      })),
    [slashController.filteredCommands, slashController.query]
  );

  const send = useGuidSend({
    // Input state
    input: guidInput.input,
    creationModel: isAiCreationPage ? creation.model : undefined,
    creationConstraint: creation.selection.modelConstraint,
    creationIntent,
    setInput: guidInput.setInput,
    files: guidInput.files,
    setFiles: guidInput.setFiles,
    dir: guidInput.dir,
    setDir: guidInput.setDir,
    setLoading: guidInput.setLoading,
    loading: guidInput.loading,

    // Agent state
    selectedAssistantId: agentSelection.selectedAssistantId,
    selectedAssistantBackend: agentSelection.selectedAssistantBackend,
    selectedMode: agentSelection.selectedMode,
    selectedAcpModel: agentSelection.selectedAcpModel,
    selectedThoughtLevelValue: agentSelection.selectedThoughtLevelValue,
    current_model: modelSelection.current_model,

    guidDisabledBuiltinSkills,
    guidEnabledSkills,
    assistantDefaultSkillIds: resolvedAssistantDefaults.skillIds,
    assistantDefaultDisabledBuiltinSkillIds: resolvedAssistantDefaults.disabledBuiltinSkillIds,
    availableMcpServers,
    selectedMcpServerIds: guidSelectedMcpServerIds,
    toggledMcpIds,
    assistantDefaultMcpIds: resolvedAssistantDefaults.mcpIds,
    isGoogleAuth: modelSelection.isGoogleAuth,

    // Mention state reset
    setMentionOpen: resetMentionOpen,
    setMentionQuery: resetMentionQuery,
    setMentionSelectorOpen: resetMentionOpen,
    setMentionActiveIndex: resetMentionActiveIndex,

    // Navigation
    navigate,
    t,
    localeKey,
  });

  // --- Coordinated handlers (depend on multiple hooks) ---
  const handleComfyAction = useCallback(
    (intent: ComfyDraftIntent) => {
      setGuidTemplateSnapshot(undefined);
      if (intent.family === 'h3' && intent.intent === 'install') {
        const entry: ModelCenterEntry = {
          token: crypto.randomUUID(),
          action: 'install',
          intent: { ...intent, requestId: crypto.randomUUID() },
        };
        navigate('/ai-creation', { replace: true, state: { modelCenterEntry: entry } });
        return;
      }
      setCreationIntent(intent);
      guidInput.setInput(
        t(`guid.comfy.prompts.${intent.intent}`, {
          family: comfyFamilyDetails(intent.family, intent).name,
          profile: intent.profileId ?? '',
        })
      );
      setTemplateFocusKey(crypto.randomUUID());
    },
    [guidInput.setInput, navigate, setCreationIntent, t]
  );
  const handleInputChange = useCallback(
    (value: string) => {
      guidInput.setInput(value);
      if (!value.trim()) setCreationIntent(undefined);
    },
    [guidInput.setInput, setCreationIntent]
  );

  const handleInputKeyDown = useCallback(
    (event: React.KeyboardEvent) => {
      if (slashController.onKeyDown(event)) {
        return;
      }

      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        // Empty input is allowed — it creates an empty conversation ("start
        // chat"). Mirror the send button's gate so Enter and click behave
        // identically (blocked only while loading or with no assistant).
        if (send.isButtonDisabled) return;
        send.sendMessageHandler();
      }
    },
    [send.isButtonDisabled, send.sendMessageHandler, slashController]
  );

  const handleSelectAssistant = useCallback(
    (assistantId: string) => {
      agentSelection.setSelectedAssistantId(assistantId);
    },
    [agentSelection.setSelectedAssistantId]
  );

  // Typewriter placeholder
  const typewriterPlaceholder = useTypewriterPlaceholder(t('conversation.welcome.placeholder'));
  const selectedAssistantRecord = useMemo(() => {
    if (!selectedAssistantId) return undefined;
    const selectedId = agentSelection.selectedAssistantId;
    const strippedId = selectedId.replace(/^builtin-/, '');
    const candidates = new Set([selectedId, `builtin-${strippedId}`, strippedId]);
    return agentSelection.assistants.find((item) => candidates.has(item.id));
  }, [agentSelection.assistants, selectedAssistantId, agentSelection.selectedAssistantId]);
  const creativePrompts = useCreativePrompts(resetAssistantRequested ? location.key : undefined);
  const selectedAssistantPrompts = useMemo(() => {
    if (!selectedAssistantId) return [];
    const resolvedPrompts =
      selectedAssistantDetail?.prompts.recommended_i18n?.[localeKey] ||
      selectedAssistantDetail?.prompts.recommended_i18n?.['en-US'] ||
      selectedAssistantDetail?.prompts.recommended ||
      selectedAssistantRecord?.prompts_i18n?.[localeKey] ||
      selectedAssistantRecord?.prompts_i18n?.['en-US'] ||
      selectedAssistantRecord?.prompts ||
      [];

    if (resolvedPrompts.length > 0) {
      return resolvedPrompts;
    }

    return [];
  }, [localeKey, selectedAssistantDetail, selectedAssistantRecord, selectedAssistantId]);
  const promptSuggestions = selectedAssistantPrompts.length
    ? selectedAssistantPrompts
    : selectedAssistantId
      ? creativePrompts.keys.map((key) => t(`guid.defaultPrompts.${key}`))
      : [];

  // Sync disabledBuiltinSkills + enabledSkills from assistant detail defaults.
  useEffect(() => {
    if (!selectedAssistantId || !selectedAssistantDetail) {
      setGuidDisabledBuiltinSkills(undefined);
      setGuidEnabledSkills(undefined);
      return;
    }

    const resolvedDefaults = resolveGuidAssistantDefaults(selectedAssistantDetail, availableMcpServers);
    setGuidDisabledBuiltinSkills(resolvedDefaults.disabledBuiltinSkillIds);
    setGuidEnabledSkills(resolvedDefaults.skillIds);
  }, [selectedAssistantDetail, selectedAssistantId]);

  const assistantDefaultsSignature =
    selectedAssistantId && selectedAssistantDetail
      ? JSON.stringify({
          assistantId: selectedAssistantId,
          backend: agentSelection.selectedAssistantBackend,
          defaults: selectedAssistantDetail.defaults,
          availableMcpIds: availableMcpServers.filter((server) => server.enabled).map((server) => server.id),
          preferences: {
            last_model_id: selectedAssistantDetail.preferences.last_model_id,
            last_permission_value: selectedAssistantDetail.preferences.last_permission_value,
            last_thought_level_value: selectedAssistantDetail.preferences.last_thought_level_value,
            last_mcp_ids: selectedAssistantDetail.preferences.last_mcp_ids,
          },
          availableModels: {
            acp: agentSelection.currentAcpCachedModelInfo?.available_models.map((model) => model.id) ?? [],
            aionrs: modelSelection.modelList.map((provider) => ({
              id: provider.id,
              models: provider.models,
            })),
          },
          availableModes: agentSelection.currentAgentModeOptions.map((mode) => mode.value),
          availableThoughtLevels: agentSelection.currentThoughtLevelOption?.options.map((option) => option.value) ?? [],
        })
      : null;
  const [appliedAssistantDefaultsKey, setAppliedAssistantDefaultsKey] = useState<string | null>(null);
  const appliedAssistantDefaultsKeyRef = useRef<string | null>(null);
  const manualModelSelectionAssistantRef = useRef<string | null>(null);
  const manualModeSelectionAssistantRef = useRef<string | null>(null);
  const manualThoughtLevelSelectionAssistantRef = useRef<string | null>(null);
  useEffect(() => {
    if (!selectedAssistantId || !selectedAssistantDetail) {
      appliedAssistantDefaultsKeyRef.current = null;
      setAppliedAssistantDefaultsKey(null);
      manualModelSelectionAssistantRef.current = null;
      manualModeSelectionAssistantRef.current = null;
      manualThoughtLevelSelectionAssistantRef.current = null;
      return;
    }

    const signature = assistantDefaultsSignature;
    if (appliedAssistantDefaultsKeyRef.current === signature) {
      return;
    }
    appliedAssistantDefaultsKeyRef.current = signature;

    const applyAssistantDefaults = async () => {
      const resolvedDefaults = resolvedAssistantDefaults;
      const effectiveBackend = agentSelection.selectedAssistantBackend;
      const shouldApplyDefaultModel = manualModelSelectionAssistantRef.current !== selectedAssistantId;
      const shouldApplyDefaultThoughtLevel = manualThoughtLevelSelectionAssistantRef.current !== selectedAssistantId;

      // Apply the permission before any async model selection. Refreshing providers
      // or MCP entries must not undo a manual choice made on this composer.
      if (resolvedDefaults.permissionMode && manualModeSelectionAssistantRef.current !== selectedAssistantId) {
        const modes = agentSelection.currentAgentModeOptions;
        const selected =
          modes.length === 0 || modes.some((mode) => mode.value === resolvedDefaults.permissionMode)
            ? resolvedDefaults.permissionMode
            : modes[0].value;
        agentSelection.setSelectedMode(selected, { persistPreference: false });
      }

      if (shouldApplyDefaultModel && effectiveBackend === 'aionrs') {
        if (resolvedDefaults.modelId) {
          const matchedProvider = modelSelection.modelList.find((provider) =>
            provider.models.includes(resolvedDefaults.modelId!)
          );
          if (matchedProvider) {
            await modelSelection.setCurrentModel(
              {
                ...matchedProvider,
                use_model: resolvedDefaults.modelId,
              },
              {
                persistPreference: false,
                automatic: true,
                fixed: selectedAssistantDetail.defaults.model.mode === 'fixed',
              }
            );
          }
        } else {
          await modelSelection.resetCurrentModel({ persistPreference: false });
        }
      } else if (shouldApplyDefaultModel && resolvedDefaults.modelId) {
        const availableModelIds = new Set(agentSelection.currentAcpCachedModelInfo?.available_models.map((m) => m.id));
        agentSelection.setSelectedAcpModel(
          availableModelIds.size === 0 || availableModelIds.has(resolvedDefaults.modelId)
            ? resolvedDefaults.modelId
            : null,
          { persistPreference: false }
        );
      } else if (shouldApplyDefaultModel) {
        agentSelection.setSelectedAcpModel(null, { persistPreference: false });
      }

      if (appliedAssistantDefaultsKeyRef.current !== signature) return;
      if (shouldApplyDefaultThoughtLevel && agentSelection.currentThoughtLevelOption) {
        const availableThoughtLevelValues = new Set(
          agentSelection.currentThoughtLevelOption.options.map((option) => option.value)
        );
        if (resolvedDefaults.thoughtLevel && availableThoughtLevelValues.has(resolvedDefaults.thoughtLevel)) {
          agentSelection.setSelectedThoughtLevelValue(resolvedDefaults.thoughtLevel, { persistPreference: false });
        } else {
          const fallbackThoughtLevel =
            agentSelection.currentThoughtLevelOption.currentValue ||
            agentSelection.currentThoughtLevelOption.options[0]?.value ||
            '';
          agentSelection.setSelectedThoughtLevelValue(fallbackThoughtLevel, { persistPreference: false });
        }
      }
      setGuidSelectedMcpServerIds(resolvedDefaults.mcpIds);
      setToggledMcpIds(new Set());
      if (appliedAssistantDefaultsKeyRef.current === signature) setAppliedAssistantDefaultsKey(signature);
    };

    void applyAssistantDefaults().catch((error) => {
      console.error('[GuidPage] Failed to apply assistant defaults:', error);
    });
  }, [
    assistantDefaultsSignature,
    resolvedAssistantDefaults,
    agentSelection.currentAcpCachedModelInfo?.available_models,
    agentSelection.currentAgentModeOptions,
    agentSelection.currentThoughtLevelOption,
    agentSelection.selectedAssistantBackend,
    agentSelection.setSelectedAcpModel,
    agentSelection.setSelectedMode,
    agentSelection.setSelectedThoughtLevelValue,
    modelSelection.modelList,
    modelSelection.resetCurrentModel,
    modelSelection.setCurrentModel,
    selectedAssistantId,
    selectedAssistantDetail,
  ]);

  const setGuidSelectedMode = useCallback(
    (mode: React.SetStateAction<string>) => {
      manualModeSelectionAssistantRef.current = selectedAssistantId;
      agentSelection.setSelectedMode(mode, { persistPreference: !hasSelectedAssistant });
    },
    [agentSelection, hasSelectedAssistant, selectedAssistantId]
  );
  const setGuidSelectedAcpModel = useCallback(
    (model: React.SetStateAction<string | null>) => {
      manualModelSelectionAssistantRef.current = selectedAssistantId;
      agentSelection.setSelectedAcpModel(model, { persistPreference: !hasSelectedAssistant });
    },
    [agentSelection, hasSelectedAssistant, selectedAssistantId]
  );
  const setGuidSelectedThoughtLevel = useCallback(
    (value: string) => {
      manualThoughtLevelSelectionAssistantRef.current = selectedAssistantId;
      agentSelection.setSelectedThoughtLevelValue(value, { persistPreference: !hasSelectedAssistant });
    },
    [agentSelection, hasSelectedAssistant, selectedAssistantId]
  );
  const setGuidCurrentModel = useCallback(
    (model: TProviderWithModel) => {
      manualModelSelectionAssistantRef.current = selectedAssistantId;
      return modelSelection.setCurrentModel(model);
    },
    [modelSelection, selectedAssistantId]
  );

  // Reset guid-local options before paint while retaining the unsent draft.
  // When a caller navigates here with a `prefillPrompt` (e.g. "Create via chat"
  // from the scheduled tasks page), seed or append it as requested.
  //
  // The prefill is consumed once per navigation: a ref keyed on location.key
  // guards against re-seeding if the user later clears the input and returns to
  // this history entry (e.g. via back navigation), which would otherwise revive
  // the prompt from the still-present location.state.
  const consumedPrefillKeyRef = useRef<string | null>(null);
  // When a "via chat" navigation also pins an assistant (selectedAssistantId),
  // the assistant-selection cleanup effect below fires a state-clearing
  // replace() that churns location.key. This flag lets exactly one follow-up
  // pass retain the prefilled attachments and workspace as well.
  const skipNextClearRef = useRef(false);
  useLayoutEffect(() => {
    const prefillState = location.state as GuidNavigationState | null;
    const prefillPrompt = prefillState?.prefillPrompt;
    const prefillFiles = prefillState?.prefillFiles;
    const preserveCurrentDraft = Boolean(prefillState?.preservePrefillDraft || skipNextClearRef.current);
    if (prefillPrompt && consumedPrefillKeyRef.current !== location.key) {
      // Consume prompt + optional attachments (e.g. bug-report screenshots) once.
      consumedPrefillKeyRef.current = location.key;
      skipNextClearRef.current = true;
      if (prefillState.preservePrefillDraft) {
        guidInput.setInput((draft) => appendPromptToDraft(draft, prefillPrompt));
      } else {
        setCreationIntent(undefined);
        guidInput.setInput(prefillPrompt);
        // Prefill attachments (e.g. "via chat" screenshots) arrive as bare paths
        // with no source tag; treat them as uploads to preserve prior behavior.
        guidInput.setFiles(prefillFiles && prefillFiles.length > 0 ? prefillFiles.map(uploadFileRef) : []);
      }
    } else if (skipNextClearRef.current) {
      // Keep the prefilled options during the state-clearing replace().
      skipNextClearRef.current = false;
    } else {
      // Navigating to a fresh chat resets its options but leaves its draft intact.
      guidInput.setFiles([]);
    }
    guidInput.setLoading(false);
    if (!preserveCurrentDraft && !(location.state as { workspace?: string } | null)?.workspace) {
      guidInput.setDir('');
    }
  }, [
    guidInput.setDir,
    guidInput.setFiles,
    guidInput.setInput,
    guidInput.setLoading,
    location.key,
    location.state,
    resetAssistantRequested,
  ]);

  // A draft-preserving prefill is an action, not durable navigation state.
  // Strip it after consumption so browser history or a remount cannot replay it.
  useEffect(() => {
    const prefillState = location.state as GuidNavigationState | null;
    if (!prefillState?.preservePrefillDraft || !prefillState.prefillPrompt) return;

    const {
      prefillPrompt: _prefillPrompt,
      prefillFiles: _prefillFiles,
      preservePrefillDraft: _preservePrefillDraft,
      focusPrefill: _focusPrefill,
      ...remainingState
    } = prefillState;
    navigate(`${location.pathname}${location.search}${location.hash}`, {
      replace: true,
      state: Object.keys(remainingState).length > 0 ? remainingState : null,
    });
  }, [location.hash, location.pathname, location.search, location.state, navigate]);

  // Clear resetAssistant from location.state after the hook has consumed it,
  // so that re-renders don't re-trigger the reset logic.
  //
  // Must go through React Router's navigate — raw window.history.replaceState
  // with `location.pathname` would write the HashRouter virtual path (e.g.
  // '/guid') into the browser's real URL and strip the leading '#'. On the
  // next hard reload, the browser would then request '/guid' directly from
  // the dev server (which has no SPA fallback) and 404.
  useEffect(() => {
    if (!resetAssistantRequested && !preselectAssistantId) return;
    navigate(`${location.pathname}${location.search}${location.hash}`, { replace: true, state: null });
  }, [resetAssistantRequested, preselectAssistantId, location.pathname, location.search, location.hash, navigate]);

  const centerEntry = navState?.modelCenterEntry;
  const centerIntent = centerEntry?.action === 'install' ? centerEntry.intent : undefined;
  const centerPrompt = centerIntent
    ? t(`guid.comfy.prompts.${centerIntent.intent}`, {
        family: comfyFamilyDetails(centerIntent.family, centerIntent).name,
        profile: centerIntent.profileId ?? '',
      }) +
      (centerIntent.installContext
        ? '\n\n' +
          t('guid.localModels.installContext', {
            directory: centerIntent.installContext.installDirectory,
            checkedAt: centerIntent.installContext.checkedAt,
            candidate: centerIntent.installContext.candidateId ?? t('guid.localModels.automaticCandidate'),
          })
        : '')
    : '';
  useModelCenterEntry({
    entry: centerEntry,
    intent: creationIntent,
    input: guidInput.input,
    prompt: centerPrompt,
    ready:
      !send.isButtonDisabled &&
      assistantDefaultsSignature !== null &&
      appliedAssistantDefaultsKey === assistantDefaultsSignature &&
      (agentSelection.selectedAssistantBackend !== 'aionrs' || Boolean(modelSelection.current_model)),
    setIntent: setCreationIntent,
    setInput: guidInput.setInput,
    resetAttachments: () => {
      guidInput.setFiles([]);
      guidInput.setDir('');
      setGuidTemplateSnapshot(undefined);
    },
    selectProfile: (profileId, kind) =>
      creation.setSelection((prior) => ({
        ...prior,
        kind,
        source: 'local',
        modelIds: { ...prior.modelIds, [`local-${kind}`]: profileId },
        modelConstraint: undefined,
      })),
    consume: () => {
      const { modelCenterEntry: _entry, ...remaining } = navState ?? {};
      navigate(`${location.pathname}${location.search}`, { replace: true, state: remaining });
    },
    send: send.sendMessageHandler,
  });

  // Agents that use configured model providers instead of ACP probe-based models.
  // Only aionrs now — Gemini runs as a regular ACP backend with ACP-cached models.
  const PROVIDER_BASED_AGENTS = new Set(['aionrs']);
  const isGeminiMode = PROVIDER_BASED_AGENTS.has(agentSelection.selectedAssistantBackend);

  // Build the mention dropdown node
  // Build the model selector node
  const modelSelectorNode = (
    <GuidModelSelector
      isGeminiMode={isGeminiMode}
      modelList={modelSelection.modelList}
      current_model={modelSelection.current_model}
      setCurrentModel={setGuidCurrentModel}
      currentAcpCachedModelInfo={agentSelection.currentAcpCachedModelInfo}
      selectedAcpModel={agentSelection.selectedAcpModel}
      setSelectedAcpModel={setGuidSelectedAcpModel}
      thoughtLevelOption={isGeminiMode ? null : agentSelection.currentThoughtLevelOption}
      onThoughtLevelSelect={setGuidSelectedThoughtLevel}
    />
  );

  const handleSpeechTranscript = useCallback(
    (transcript: string) => {
      guidInput.setInput((prev) => appendSpeechTranscript(prev, transcript));
    },
    [guidInput.setInput]
  );
  const { handleLiveTranscript } = useLiveTranscriptInsertion(guidInput.setInput);

  // Build the action row
  const actionRowNode = (
    <GuidActionRow
      creationControls={
        isAiCreationPage && creationIntent ? (
          <div className='flex items-center flex-wrap gap-8px text-13px' data-testid='creation-install-target'>
            <span className='text-t-secondary'>{t(`guid.comfy.actions.${creationIntent.intent}`)}</span>
            <strong>{comfyFamilyDetails(creationIntent.family, creationIntent).name}</strong>
            <Button size='mini' type='text' onClick={() => handleInputChange('')}>
              {t('common.cancel')}
            </Button>
          </div>
        ) : isAiCreationPage ? (
          <CreationControls
            selection={creation.selection}
            models={creation.models}
            model={creation.model}
            inventoryError={creation.inventoryError}
            accountMedia={creation.accountMedia}
            files={displayFilePaths}
            onChange={(update) => {
              setCreationIntent(undefined);
              creation.setSelection(update);
            }}
            onManageLocal={(model) => navigate(`/local-models?kind=${model.kind}`)}
          />
        ) : undefined
      }
      files={displayFilePaths}
      onFilesUploaded={guidInput.handleFilesUploaded}
      onFilesPicked={guidInput.handleFilesPicked}
      modelSelectorNode={modelSelectorNode}
      isGeminiMode={isGeminiMode}
      modelList={modelSelection.modelList}
      current_model={modelSelection.current_model}
      setCurrentModel={setGuidCurrentModel}
      currentAcpCachedModelInfo={agentSelection.currentAcpCachedModelInfo}
      selectedAcpModel={agentSelection.selectedAcpModel}
      setSelectedAcpModel={setGuidSelectedAcpModel}
      thoughtLevelOption={isGeminiMode ? null : agentSelection.currentThoughtLevelOption}
      onThoughtLevelSelect={setGuidSelectedThoughtLevel}
      modeBackend={agentSelection.selectedAssistantBackend}
      selectedMode={agentSelection.selectedMode}
      dynamicModes={agentSelection.currentAgentModeOptions}
      onModeSelect={setGuidSelectedMode}
      allSkills={allSkills}
      disabledBuiltinSkills={guidDisabledBuiltinSkills ?? []}
      enabledSkills={guidEnabledSkills ?? []}
      onToggleSkill={handleToggleSkill}
      mcpServers={availableMcpServers}
      selectedMcpServerIds={guidSelectedMcpServerIds ?? []}
      onToggleMcpServer={handleToggleMcpServer}
      speechInputNode={
        <SpeechInputButton onLiveTranscript={handleLiveTranscript} onTranscript={handleSpeechTranscript} />
      }
      loading={guidInput.loading}
      isButtonDisabled={send.isButtonDisabled}
      onSend={send.sendMessageHandler}
    />
  );
  const slashCommandMenuNode = slashController.isOpen ? (
    <SlashCommandMenu
      title={t('messages.slash.title', { defaultValue: 'Commands' })}
      hint={t('messages.slash.hint', { defaultValue: 'Type / to open command menu' })}
      items={slashMenuItems}
      activeIndex={slashController.activeIndex}
      loading={false}
      onHoverItem={slashController.setActiveIndex}
      onSelectItem={(item) => {
        const targetIndex = slashController.filteredCommands.findIndex((command) => command.name === item.key);
        if (targetIndex >= 0) {
          slashController.onSelectByIndex(targetIndex);
        }
      }}
      emptyText={t('messages.slash.empty', { defaultValue: 'No commands found' })}
    />
  ) : null;

  return (
    <ConfigProvider getPopupContainer={() => guidContainerRef.current || document.body}>
      <div ref={guidContainerRef} className={`${styles.guidContainer} ${isAiCreationPage ? styles.creationPage : ''}`}>
        <div className={`${styles.guidLayout} ${isAiCreationPage ? styles.creationScrollArea : ''}`}>
          <div className={styles.heroHeader}>
            <div className='text-center'>
              <p className='text-2xl font-semibold mb-0 text-t-primary text-center'>
                {isAiCreationPage ? t('guid.aiCreation') : t('conversation.welcome.title')}
              </p>
              {isAiCreationPage && (
                <p className='mt-6px mb-0 text-14px text-t-secondary'>{t('guid.aiCreationSubtitle')}</p>
              )}
            </div>
          </div>

          <div className={isAiCreationPage ? styles.creationComposer : undefined}>
            <AssistantSelectionArea
              creationContext={isAiCreationPage}
              selectedAssistantId={agentSelection.selectedAssistantId}
              assistants={agentSelection.assistants}
              localeKey={localeKey}
              onSelectAssistant={handleSelectAssistant}
            />

            {!isAiCreationPage && agentSelection.selectedAssistantBackend === 'aionrs' && (
              <ManagedImageNotice model={modelSelection.current_model} files={displayFilePaths} />
            )}
            <GuidInputCard
              focusRequestKey={
                templateFocusKey || (navState?.focusPrefill && navState.prefillPrompt ? location.key : undefined)
              }
              scrollOnFocusRequest={isAiCreationPage && Boolean(templateFocusKey)}
              minRows={isAiCreationPage ? 5 : undefined}
              input={guidInput.input}
              onInputChange={handleInputChange}
              onKeyDown={handleInputKeyDown}
              onPaste={guidInput.onPaste}
              onFocus={guidInput.handleTextareaFocus}
              onBlur={guidInput.handleTextareaBlur}
              placeholder={typewriterPlaceholder || t('conversation.welcome.placeholder')}
              isInputActive={guidInput.isInputFocused}
              isFileDragging={guidInput.isFileDragging}
              activeBorderColor={activeBorderColor}
              inactiveBorderColor={inactiveBorderColor}
              activeShadow={activeShadow}
              dragHandlers={guidInput.dragHandlers}
              files={displayFilePaths}
              onRemoveFile={guidInput.handleRemoveFile}
              actionRow={actionRowNode}
              slashCommandMenu={slashCommandMenuNode}
              workspaceDir={guidInput.dir}
              onSelectWorkspace={(dir) => guidInput.setDir(dir)}
              onClearWorkspace={() => guidInput.setDir('')}
            />
          </div>

          {isAiCreationPage ? (
            <>
              {content.pending && (
                <Button type='secondary' onClick={content.accept}>
                  {t('update.content.refreshPage')}
                </Button>
              )}
              {content.error && <p role='status'>{t('update.content.unavailable')}</p>}
              {content.loading && <p role='status'>{t('update.content.loading')}</p>}
              <ComfyModelCards
                catalog={content.current}
                profiles={creation.profiles}
                workflowPreparations={creation.workflowPreparations}
                selectedProfileId={creation.selection.source === 'local' ? creation.model.profileId : undefined}
                loading={creation.isLoading}
                unavailable={!!creation.error}
                incomplete={Boolean(creation.inventoryError)}
                onAction={handleComfyAction}
                onUseProfile={(profile) => {
                  setCreationIntent(undefined);
                  creation.setSelection((previous) => ({
                    ...previous,
                    kind: profile.kind,
                    source: 'local',
                    modelIds: { ...previous.modelIds, [`local-${profile.kind}`]: profile.id },
                  }));
                  setTemplateFocusKey(crypto.randomUUID());
                }}
              />
              <CreationTemplates
                catalog={content.current}
                onUseTemplate={(prompt, template) => {
                  setCreationIntent(undefined);
                  guidInput.setInput(prompt);
                  if (content.current)
                    setGuidTemplateSnapshot(
                      captureTemplateSnapshot(
                        template,
                        content.current.releaseSequence,
                        i18n.language,
                        content.current.defaultLocale
                      )
                    );
                  creation.setSelection((previous) => ({ ...previous, kind: template.kind }));
                  setTemplateFocusKey(crypto.randomUUID());
                }}
              />
            </>
          ) : promptSuggestions.length > 0 ? (
            <div className={styles.promptExamples}>
              <div className={styles.promptHeader}>
                <span className={styles.assistantPromptHint}>{t('guid.promptExamplesHint')}</span>
                {!selectedAssistantPrompts.length && (
                  <Button type='text' size='mini' icon={<Refresh size={13} />} onClick={creativePrompts.refresh}>
                    {t('guid.refreshPrompts')}
                  </Button>
                )}
              </div>
              <div className={styles.promptGrid}>
                {promptSuggestions.map((prompt, index) => (
                  <Button
                    key={`${index}-${prompt}`}
                    type='text'
                    className={`${styles.promptSuggestion} !whitespace-normal !break-words`}
                    onClick={() => {
                      guidInput.setInput(prompt);
                      guidInput.handleTextareaFocus();
                    }}
                  >
                    <span>{prompt}</span>
                    <ArrowRightUp theme='outline' size='13' className={styles.promptArrow} />
                  </Button>
                ))}
              </div>
            </div>
          ) : null}
        </div>
        <QuickActionButtons
          onOpenLink={openLink}
          onOpenBugReport={() => setShowFeedbackModal(true)}
          inactiveBorderColor={inactiveBorderColor}
          activeShadow={activeShadow}
        />
        <FeedbackReportModal visible={showFeedbackModal} onCancel={() => setShowFeedbackModal(false)} />
      </div>
    </ConfigProvider>
  );
};

export default GuidPage;
