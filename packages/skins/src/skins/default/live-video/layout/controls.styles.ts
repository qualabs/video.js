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
    // The timeline shows only on a DVR stream, in place of the spacer.
    timeSliderGroup: {
      utilities: 'hidden flex-1 items-center rtl:flex-row-reverse gap-2.5 px-2 media-lg:px-3 data-dvr:flex',
    },
    dvrSpacer: {
      utilities: 'data-dvr:hidden',
    },
    // The slider shrinks with the player instead of holding the shared minimum width.
    timeSlider: {
      utilities: 'min-w-0! media-max-4xs:hidden',
    },
    // From 4xs to 2xs the slider takes the time's room; important to beat the shared time rules.
    currentTimeValue: {
      utilities: 'media-4xs:media-max-2xs:hidden!',
    },
  },
});
