/**
 * The app's `Text` — react-native's, plus the 字体增强 halo.
 *
 * React Native has no text stroke, so a shadow with no offset and a small radius
 * is the closest thing: it draws a halo around every glyph, which is what keeps
 * a line readable when 底板不透明 has let a photo through to the text.
 *
 * `className` is forwarded untouched: this module imports `Text` from
 * 'react-native', which uniwind's metro resolver has already replaced with its
 * own wrapped component, so the classNames still resolve.
 */
import { Text as NativeText, type TextProps } from 'react-native';

import { textOutlineColorFor } from '../lib/appearance';
import { useAppearance } from '../lib/appearance-store';

import { useUniwind } from 'uniwind';

export function Text({ style, ...rest }: TextProps) {
  const strong = useAppearance((state) => state.strongText);
  const { theme } = useUniwind();
  if (!strong) {
    return <NativeText style={style} {...rest} />;
  }
  const dark = theme === 'dark';
  return (
    <NativeText
      style={[
        {
          textShadowColor: textOutlineColorFor(dark),
          textShadowOffset: { width: 0, height: 0 },
          textShadowRadius: 3,
        },
        style,
      ]}
      {...rest}
    />
  );
}
