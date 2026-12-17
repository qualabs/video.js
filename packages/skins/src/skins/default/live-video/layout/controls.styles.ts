import { styles } from 'vjsc/styles';

export default styles({
  file: 'live-video/controls.css',
  prefix: 'video-controls',
  rules: {
    spaced: {
      utilities: 'gap-px',
    },
    settingsButton: {
      utilities: 'media-max-lg:hidden',
    },
    // The time slider shows only while the live button reports a seekable live window (DVR); without one the bar keeps
    // its spacer.
    timeSliderGroup: {
      utilities: [
        'hidden flex-1 items-center rtl:flex-row-reverse gap-2.5 px-2 media-lg:px-3',
        'group-has-[[data-dvr]]/controls:flex',
      ],
    },
    dvrSpacer: {
      utilities: 'group-has-[[data-dvr]]/controls:hidden',
    },
    timeSlider: {
      utilities: 'min-w-0! media-max-4xs:hidden',
    },
    currentTimeValue: {
      utilities: 'media-max-2xs:hidden!',
    },
  },
});
