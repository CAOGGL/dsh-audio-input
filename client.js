window.__ModuleLoader__.load({
  id: '@local/dsh-audio-input',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'dsh-audio-input'
    const ENTRY_ID = 'dsh-audio-input'
    const SETTING_FIELD = 'precision'
    const DEFAULT_PRECISION = 'balanced'
    const PRECISIONS = ['compact', 'balanced', 'high']

    const COPY = {
      en: {
        title: 'Audio precision',
        description: 'Choose how much detail the plugin keeps when converting audio for the active audio-capable model. Original files and conversation history are never modified.',
        groupTitle: 'Listening precision',
        groupHint: 'Changes are saved in your DSH configuration and apply to the next audio request.',
        'compact.name': 'Data saver',
        'compact.specs': '16 kHz · Mono · 32 kbps MP3',
        'compact.description': 'Smallest requests. Best for speech and basic tone; fine musical detail may be reduced.',
        'balanced.name': 'Standard',
        'balanced.specs': '24 kHz · Mono · 64 kbps MP3',
        'balanced.description': 'Recommended default. A balanced choice for speech, music, and timbre.',
        'high.name': 'High precision',
        'high.specs': '48 kHz · Stereo · 128 kbps MP3',
        'high.description': 'Keeps more high-frequency and stereo detail for shorter clips. Long recordings automatically use a lower tier that fits the request budget.',
        recommended: 'Recommended',
        current: 'Current',
        loading: 'Loading audio precision…',
        unavailable: 'This Host profile does not expose the audio precision setting.',
        readOnly: 'The current configuration is read-only.',
        saving: 'Saving and applying…',
        saved: 'Saved. The next audio request will use this precision.',
        saveFailed: 'Could not save the audio precision setting.',
        immediateHint: 'Your choice is stored in the DSH profile.',
        footnote: 'Compressed copies are used only for model listening; originals stay untouched. Each request prioritizes the newest recordings within a 60 MiB decoded-audio budget. Earlier audio may be transiently omitted and can be loaded again with listen_audio.',
      },
      zh: {
        title: '音频精度',
        description: '选择插件把音频发给当前音频理解模型时保留的细节程度。原始文件和对话历史不会被修改。',
        groupTitle: '听音精度',
        groupHint: '保存到 DSH 配置后，对下一次音频请求生效，无需重启插件。',
        'compact.name': '省流',
        'compact.specs': '16 kHz · 单声道 · 32 kbps MP3',
        'compact.description': '请求最小，适合语音和基础语气；细腻的音乐细节会有所减少。',
        'balanced.name': '标准',
        'balanced.specs': '24 kHz · 单声道 · 64 kbps MP3',
        'balanced.description': '推荐默认。在语音、音乐和音色细节之间保持均衡。',
        'high.name': '高精度',
        'high.specs': '48 kHz · 双声道 · 128 kbps MP3',
        'high.description': '保留更多高频与立体声细节，适合较短的录音片段。较长录音会自动改用能装入请求预算的较低档位。',
        recommended: '推荐',
        current: '当前',
        loading: '正在读取音频精度设置…',
        unavailable: '当前宿主配置没有提供音频精度设置表单。',
        readOnly: '当前配置为只读，无法保存。',
        saving: '正在保存并应用…',
        saved: '已保存，下一次音频请求将使用该档位。',
        saveFailed: '保存音频精度设置失败，请重试。',
        immediateHint: '当前选择保存在你的 DSH 配置中。',
        footnote: '压缩副本只用于模型听音，原文件保持不变。每次请求按 60 MiB 解码音频预算优先保留最新录音；较早音频可能被临时省略，可用 listen_audio 重新加载。',
      },
    }

    const COLORS = {
      text: 'var(--dsw-alias-label-primary)',
      muted: 'var(--dsw-alias-label-secondary)',
      border: 'var(--dsw-alias-border-l1)',
      strongBorder: 'var(--dsw-alias-border-l2)',
      accent: 'var(--dsw-alias-brand-primary)',
      surface: 'var(--dsw-alias-bg-layer-1)',
      nested: 'var(--dsw-alias-bg-layer-2)',
      error: 'var(--dsw-alias-state-error-primary)',
      success: 'var(--dsw-alias-state-success-primary)',
      warn: 'var(--dsw-alias-state-warn-primary)',
    }

    return {
      inject: ['slots', 'configForms', 'locale'],
      apply(ctx) {
        ctx.effect(() => {
          try {
            return ctx.locale.register(NS, COPY)
          } catch {
            return () => {}
          }
        }, 'dsh-audio-input: settings locale')

        const form = ctx.configForms.get(ENTRY_ID)

        function useFormSnapshot() {
          return React.useSyncExternalStore(
            React.useCallback(listener => form.subscribe(listener), []),
            React.useCallback(() => form.getSnapshot(), []),
          )
        }

        function useLocaleRevision() {
          return React.useSyncExternalStore(
            React.useCallback(listener => ctx.locale.subscribe(listener), []),
            React.useCallback(() => ctx.locale.getSnapshot().revision, []),
          )
        }

        function AudioPrecisionPage() {
          useLocaleRevision()
          const snapshot = useFormSnapshot()
          const [pending, setPending] = React.useState(null)
          const [feedback, setFeedback] = React.useState(null)
          const [hovered, setHovered] = React.useState(null)
          const t = ctx.locale.bind(NS)
          const stored = snapshot.value && typeof snapshot.value[SETTING_FIELD] === 'string'
            ? snapshot.value[SETTING_FIELD] : undefined
          const selected = PRECISIONS.includes(stored) ? stored : DEFAULT_PRECISION
          const ready = snapshot.status === 'ready'
          const disabled = !ready || !snapshot.writable || pending !== null

          async function choose(id) {
            if (disabled || id === selected) return
            setPending(id)
            setFeedback(null)
            try {
              const accepted = await form.set(SETTING_FIELD, id)
              setFeedback(accepted ? { kind: 'saved' } : { kind: 'error', detail: '' })
            } catch (error) {
              setFeedback({ kind: 'error', detail: error instanceof Error ? error.message : String(error) })
            } finally {
              setPending(null)
            }
          }

          let statusText = t('immediateHint')
          let statusColor = COLORS.muted
          let statusWeight = 400
          if (snapshot.status === 'loading') {
            statusText = t('loading')
          } else if (snapshot.status === 'unavailable') {
            statusText = t('unavailable')
            statusColor = COLORS.error
          } else if (!snapshot.writable) {
            statusText = t('readOnly')
            statusColor = COLORS.warn
          } else if (pending !== null) {
            statusText = t('saving')
            statusColor = COLORS.accent
            statusWeight = 500
          } else if (feedback?.kind === 'saved') {
            statusText = t('saved')
            statusColor = COLORS.success
            statusWeight = 500
          } else if (feedback?.kind === 'error') {
            statusText = feedback.detail ? `${t('saveFailed')} ${feedback.detail}` : t('saveFailed')
            statusColor = COLORS.error
            statusWeight = 500
          }

          const optionCard = (id) => {
            const isSelected = id === selected
            const isHovered = hovered === id && !disabled && !isSelected
            return h('button', {
              key: id,
              type: 'button',
              role: 'radio',
              'aria-checked': isSelected,
              'aria-label': `${t(`${id}.name`)}, ${t(`${id}.specs`)}`,
              'data-audio-precision-option': id,
              disabled,
              onClick: () => { void choose(id) },
              onMouseEnter: () => setHovered(id),
              onMouseLeave: () => setHovered(current => current === id ? null : current),
              onFocus: () => setHovered(id),
              onBlur: () => setHovered(current => current === id ? null : current),
              style: {
                display: 'flex',
                alignItems: 'flex-start',
                gap: '12px',
                width: '100%',
                padding: '14px 16px',
                textAlign: 'left',
                color: COLORS.text,
                font: 'inherit',
                cursor: disabled ? 'not-allowed' : isSelected ? 'default' : 'pointer',
                opacity: disabled && !isSelected ? 0.66 : 1,
                borderRadius: '11px',
                border: `1px solid ${isSelected ? COLORS.accent : isHovered ? COLORS.strongBorder : COLORS.border}`,
                background: isSelected ? COLORS.nested : isHovered ? COLORS.surface : 'transparent',
                transition: 'border-color 120ms ease, background-color 120ms ease',
                boxSizing: 'border-box',
              },
            },
            h('span', {
              'aria-hidden': true,
              style: {
                width: '18px', height: '18px', flex: '0 0 auto', marginTop: '1px',
                borderRadius: '50%', display: 'grid', placeItems: 'center',
                border: `${isSelected ? 5 : 1.5}px solid ${isSelected ? COLORS.accent : COLORS.strongBorder}`,
                boxSizing: 'border-box', background: 'transparent',
              },
            }),
            h('span', { style: { display: 'flex', flexDirection: 'column', gap: '4px', minWidth: 0, flex: '1 1 auto' } },
              h('span', { style: { display: 'flex', alignItems: 'center', flexWrap: 'wrap', gap: '8px' } },
                h('span', { style: { fontSize: '14px', lineHeight: '20px', fontWeight: 600 } }, t(`${id}.name`)),
                id === 'balanced'
                  ? h('span', {
                      style: {
                        padding: '1px 7px', borderRadius: '999px', fontSize: '11px', lineHeight: '17px',
                        color: COLORS.accent, background: COLORS.nested, border: `1px solid ${COLORS.border}`,
                      },
                    }, t('recommended'))
                  : null,
                isSelected
                  ? h('span', { style: { fontSize: '11px', lineHeight: '17px', color: COLORS.muted } }, t('current'))
                  : null,
              ),
              h('span', {
                style: {
                  fontFamily: 'ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
                  fontSize: '12px', lineHeight: '18px', color: COLORS.muted,
                },
              }, t(`${id}.specs`)),
              h('span', { style: { fontSize: '12.5px', lineHeight: '19px', color: COLORS.muted } }, t(`${id}.description`)),
            ))
          }

          return h('div', {
            'data-dsh-audio-precision': 'true',
            style: {
              width: '100%', maxWidth: '760px', boxSizing: 'border-box',
              color: COLORS.text, fontFamily: 'inherit',
            },
          },
          h('header', { style: { marginBottom: '20px' } },
            h('h2', { style: { margin: '0 0 8px', fontSize: '22px', lineHeight: '30px', fontWeight: 600 } }, t('title')),
            h('p', { style: { margin: 0, fontSize: '13px', lineHeight: '21px', color: COLORS.muted } }, t('description')),
          ),
          h('section', {
            'aria-label': t('groupTitle'),
            style: {
              padding: '18px', borderRadius: '14px', boxSizing: 'border-box',
              background: COLORS.surface, border: `1px solid ${COLORS.border}`,
            },
          },
          h('div', { style: { marginBottom: '14px' } },
            h('div', { style: { fontSize: '14px', lineHeight: '20px', fontWeight: 600 } }, t('groupTitle')),
            h('div', { style: { marginTop: '4px', fontSize: '12px', lineHeight: '18px', color: COLORS.muted } }, t('groupHint')),
          ),
          h('div', {
            role: 'radiogroup',
            'aria-label': t('groupTitle'),
            'aria-busy': snapshot.status === 'loading' || pending !== null,
            style: { display: 'grid', gap: '10px' },
          }, PRECISIONS.map(optionCard)),
          h('div', {
            role: 'status',
            'aria-live': 'polite',
            'data-audio-precision-status': pending !== null ? 'saving' : feedback?.kind ?? snapshot.status,
            style: {
              marginTop: '14px', minHeight: '20px', fontSize: '12px', lineHeight: '20px',
              color: statusColor, fontWeight: statusWeight,
            },
          }, statusText)),
          h('p', { style: { margin: '14px 2px 0', fontSize: '12px', lineHeight: '19px', color: COLORS.muted } }, t('footnote')))
        }

        ctx.slots.inject('settings.section', () => ctx.slots.register({
          name: 'settings.section',
          id: 'audio-input',
          order: 35,
          label: () => ctx.locale.bind(NS)('title'),
        }, AudioPrecisionPage))
      },
    }
  },
})
