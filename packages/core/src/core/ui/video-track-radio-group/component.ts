import { defineComponent } from 'vjsc/components';

import type { VideoTrackRadioGroupProps } from './core';
import { VideoTrackRadioGroupDataAttrs } from './data';

export default defineComponent({
  name: 'VideoTrackRadioGroup',
  parts: {
    Root: defineComponent<VideoTrackRadioGroupProps>(),
    Value: defineComponent(),
    Options: defineComponent(),
  },
  dataAttrs: VideoTrackRadioGroupDataAttrs,
});
