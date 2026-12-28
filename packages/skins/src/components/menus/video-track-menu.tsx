import { videoText } from '@videojs/core/i18n/text/menu';
import { SwitchesIcon } from '@videojs/icons/vjsc';
import { type Props, Template, Text } from 'vjsc/components';

import type { SkinComponentDescription } from '../../meta';
import styles from '../../styles/menus/menu.styles';
import { MenuChevron } from './menu-chevron';
import { RadioItem } from './radio-item';

export function VideoTrackMenu({ ...props }: Props<MenuProps> = {}) {
  return (
    <$.Menu.Root {...props}>
      <$.VideoTrackRadioGroup.Root>
        <$.Menu.Trigger className={styles.triggerItem}>
          <SwitchesIcon className={styles.triggerItemIcon} />
          <Text token={videoText.key}>{videoText.text}</Text>
          <Text className={styles.hint}>
            <$.VideoTrackRadioGroup.Value className={styles.hintLabel} />
            <MenuChevron />
          </Text>
        </$.Menu.Trigger>
        <$.Menu.Content className={styles.content}>
          <$.Menu.Item className={styles.backItem}>
            <MenuChevron back />
            <Text token={videoText.key}>{videoText.text}</Text>
          </$.Menu.Item>
          <$.Menu.Separator className={styles.separator} />
          <$.VideoTrackRadioGroup.Options className={styles.radioGroup}>
            <Template name="video-track-option">
              <RadioItem>
                <Template.Part name="label" />
              </RadioItem>
            </Template>
          </$.VideoTrackRadioGroup.Options>
        </$.Menu.Content>
      </$.VideoTrackRadioGroup.Root>
    </$.Menu.Root>
  );
}
import type { MenuProps } from '@videojs/core';
import * as $ from '@videojs/core/vjsc';

export const meta = {
  title: 'Video Track Menu',
  description: 'A submenu for selecting an available video track.',
} as const satisfies SkinComponentDescription;
