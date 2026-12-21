import { styles } from 'vjsc/styles';

export default styles({
  file: 'live-video/controls.css',
  prefix: 'video-controls',
  rules: {
    start: {
      utilities: 'flex items-center rtl:flex-row-reverse gap-px',
    },
    end: {
      utilities: [
        'flex items-center rtl:flex-row-reverse gap-px mask-media-volume [mask-size:400%_100%]',
        'group-has-[[data-volume-level][aria-expanded=true]]/controls:mask-media-volume-open',
      ],
    },
    settingsButton: {
      utilities: 'media-max-3xs:hidden',
    },
    // The timeline shows only on a DVR stream, in place of the spacer.
    timeSliderGroup: {
      utilities: 'hidden min-w-0 flex-1 items-center rtl:flex-row-reverse gap-2.5 px-1.5 data-dvr:flex',
    },
    dvrSpacer: {
      utilities: 'data-dvr:hidden',
    },
    timeSlider: {
      utilities: 'min-w-0! media-max-4xs:hidden',
    },
    currentTimeValue: {
      utilities: 'media-max-2xs:hidden',
    },
  },
});
