import { normalizeExpression, type Expression } from './expression.ts';
import type { SpeechTarget } from './prepare-speech.ts';
import { rateToSsml } from './ssml.ts';

const AZURE_STYLES = new Map<string, readonly string[]>([
  ['zh-CN-XiaoxiaoNeural', ['whispering', 'gentle', 'calm', 'angry', 'cheerful', 'sad', 'excited', 'fearful']],
  ['zh-CN-XiaoyiNeural', ['gentle', 'angry', 'cheerful', 'sad', 'fearful']],
  ['zh-CN-YunxiNeural', ['angry', 'cheerful', 'sad', 'fearful']],
  ['zh-CN-YunjianNeural', ['angry', 'cheerful', 'sad']],
  ['zh-CN-YunxiaNeural', ['angry', 'calm', 'cheerful', 'sad', 'fearful']],
]);
const AZURE_EMOTIONS: Partial<Record<NonNullable<Expression['emotion']>, string>> = {
  calm: 'calm', happy: 'cheerful', sad: 'sad', angry: 'angry', fearful: 'fearful', excited: 'excited',
};
const FISH_EMOTIONS: Partial<Record<NonNullable<Expression['emotion']>, string>> = {
  calm: '[calm]', happy: '[happy]', sad: '[sad]', angry: '[angry]', fearful: '[scared]', excited: '[excited]', anxious: '[anxious]',
};
const QWEN_EMOTIONS: Partial<Record<NonNullable<Expression['emotion']>, string>> = {
  calm: '平静沉稳', happy: '开心愉悦', sad: '低落悲伤', angry: '愤怒严厉',
  fearful: '害怕紧张', excited: '激动兴奋', anxious: '焦急不安',
};
const QWEN_DELIVERIES: Partial<Record<NonNullable<Expression['delivery']>, string>> = {
  whisper: '耳语轻声', shout: '高声喊叫', restrained: '克制压抑',
};
const QWEN_VOLUMES: Partial<Record<NonNullable<Expression['volume']>, string>> = {
  soft: '轻柔小声', loud: '声音响亮',
};
const QWEN_DEFAULT_INSTRUCT = 'Speak in a flat, monotone, calm, and emotionally detached voice.';

/** Canonical expression for the selected model and voice, including basic-control fallbacks. */
export function mapExpression(target: SpeechTarget, model: string, expression?: Expression): Expression | undefined {
  const effective = normalizeExpression(expression);
  if (!effective) return;
  // Quiet or restrained delivery takes precedence over an excited performance.
  if (effective.emotion === 'excited' && (effective.volume === 'soft' ||
      effective.delivery === 'whisper' || effective.delivery === 'restrained')) delete effective.emotion;

  if ((target.provider === 'fish' && (model === 's3-pro' || model === 's3-pro-free')) || target.provider === 'qwen') {
    if (effective.delivery === 'whisper' || effective.delivery === 'shout') delete effective.volume;
    return normalizeExpression(effective);
  }
  if (target.provider !== 'azure' && !(target.provider === 'speechify' && model === 'simba-3.5')) return;

  const styles = target.provider === 'azure' && model === 'default' && target.voice.language.toLowerCase() === 'zh-cn'
    ? AZURE_STYLES.get(target.voice.providerVoiceId) ?? [] : [];
  // Azure accepts one style per express-as. Delivery takes priority over emotion.
  if (effective.delivery === 'whisper' && styles.includes('whispering')) {
    delete effective.volume;
    delete effective.emotion;
    return normalizeExpression(effective);
  }
  // One Azure style slot: preserve a supported emotion and convey restraint via volume.
  if (effective.delivery === 'restrained' && effective.emotion && styles.includes(AZURE_EMOTIONS[effective.emotion] ?? '')) {
    effective.volume = 'soft';
    delete effective.delivery;
  }
  if (effective.delivery === 'restrained' && styles.includes('gentle')) {
    delete effective.emotion;
    return normalizeExpression(effective);
  }
  if (effective.delivery === 'restrained' && styles.includes('calm')) effective.emotion = 'calm';
  if (effective.emotion && !styles.includes(AZURE_EMOTIONS[effective.emotion] ?? '')) delete effective.emotion;
  // A lower/higher volume is the available approximation for unsupported whisper/shout.
  if (effective.delivery === 'whisper') effective.volume = 'soft';
  if (effective.delivery === 'shout') effective.volume = 'loud';
  delete effective.delivery;
  return normalizeExpression(effective);
}

export function azureExpressionStyle(expression?: Expression): string | undefined {
  if (expression?.delivery === 'whisper') return 'whispering';
  if (expression?.delivery === 'restrained') return 'gentle';
  if (expression?.emotion) return AZURE_EMOTIONS[expression.emotion];
}

export function expressionSsmlRate(rate: number, expression?: Expression): string {
  const factor = expression?.speed === 'slow' ? 0.9 : expression?.speed === 'fast' ? 1.1 : 1;
  return rateToSsml(rate * factor);
}

/** Add only fixed cues after literal text has been isolated and pronunciation marks rendered. */
export function fishExpressionText(text: string, expression?: Expression): string {
  if (!expression) return text;
  if (expression.speed === 'slow') text = `<slow>${text}</slow>`;
  if (expression.speed === 'fast') text = `<fast>${text}</fast>`;
  if (expression.delivery === 'whisper') text = `<whisper>${text}</whisper>`;
  if (expression.volume === 'soft') text = `<soft>${text}</soft>`;
  const emotion = expression.emotion ? FISH_EMOTIONS[expression.emotion] ?? '' : '';
  const delivery = expression.delivery === 'shout' ? '[shouting]' : expression.delivery === 'restrained' ? '[restrained tone]' : '';
  const volume = expression.volume === 'loud' ? '[loud tone]' : '';
  return `${emotion}${delivery}${volume}${text}`;
}

/** Build a bounded natural-language instruction for Qwen3-TTS 1.7B CustomVoice. */
export function qwenExpressionInstruct(expression?: Expression, rate = 1): string {
  const cues: string[] = [];
  if (expression?.delivery) {
    const cue = QWEN_DELIVERIES[expression.delivery];
    if (cue) cues.push(cue);
  }
  if (expression?.emotion) {
    const cue = QWEN_EMOTIONS[expression.emotion];
    if (cue) cues.push(cue);
  }
  if (expression?.volume) {
    const cue = QWEN_VOLUMES[expression.volume];
    if (cue) cues.push(cue);
  }
  if (!cues.length) {
    if (expression?.speed === 'slow' || rate <= 0.85) {
      return 'Speak in a flat, monotone, calm, and emotionally detached voice at a slightly slower pace.';
    }
    if (expression?.speed === 'fast' || rate >= 1.15) {
      return 'Speak in a flat, monotone, calm, and emotionally detached voice at a slightly faster pace.';
    }
    return QWEN_DEFAULT_INSTRUCT;
  }
  const speedCue = expression?.speed === 'slow' || rate <= 0.85 ? '语速偏慢'
    : expression?.speed === 'fast' || rate >= 1.15 ? '语速偏快' : '';
  const style = cues.join('、');
  return speedCue ? `用${style}的语气朗读，${speedCue}，情绪保持连贯稳定` : `用${style}的语气朗读，情绪保持连贯稳定`;
}
