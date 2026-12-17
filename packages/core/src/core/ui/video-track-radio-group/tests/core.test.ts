import type { MediaVideoTrackState } from '@videojs/media';
import { describe, expect, it, vi } from 'vite-plus/test';

import { createTranslator } from '../../../i18n';
import type { VideoTrackRadioGroupState } from '../core';
import { VideoTrackRadioGroupCore } from '../core';

function createMediaState(overrides: Partial<MediaVideoTrackState> = {}): MediaVideoTrackState {
  return {
    videoTrackList: [
      { id: 'front', kind: 'main', label: 'Front', language: '', selected: true },
      { id: 'side', kind: 'alternative', label: 'Side', language: '', selected: false },
    ],
    selectVideoTrack: vi.fn(),
    ...overrides,
  };
}

function createState(overrides: Partial<VideoTrackRadioGroupState> = {}): VideoTrackRadioGroupState {
  return {
    options: [
      { value: 'front', label: 'Front', disabled: false },
      { value: 'side', label: 'Side', disabled: false },
    ],
    value: 'front',
    disabled: false,
    hidden: false,
    availability: 'available',
    label: '',
    ...overrides,
  };
}

const trackNumber = { key: 'menu.trackNumber', text: 'Track {number}' };

describe('VideoTrackRadioGroupCore', () => {
  describe('getState', () => {
    it('projects video tracks', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(createMediaState());

      const state = core.getState();

      expect(state.options).toEqual([
        { value: 'front', label: 'Front', labelParams: { number: 1 }, disabled: false },
        { value: 'side', label: 'Side', labelParams: { number: 2 }, disabled: false },
      ]);
      expect(state.value).toBe('front');
      expect(state.label).toBe('Video');
    });

    it('falls back to the kind name, then a track number', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(
        createMediaState({
          videoTrackList: [
            { id: '0', kind: 'main', label: '', language: 'en', selected: true },
            { id: '1', kind: 'sign', label: '', language: '', selected: false },
            { id: '2', kind: 'commentary', label: '', language: '', selected: false },
            { id: '3', kind: 'captions', label: '', language: '', selected: false },
            { id: '4', kind: 'subtitles', label: '', language: '', selected: false },
            { id: '5', kind: 'alternative', label: '', language: '', selected: false },
          ],
        })
      );

      expect(core.getState().options.map(({ label, labelParams }) => ({ label, labelParams }))).toEqual([
        { label: trackNumber, labelParams: { number: 1 } },
        { label: { key: 'menu.signLanguage', text: 'Sign language' }, labelParams: { number: 2 } },
        { label: { key: 'menu.commentary', text: 'Commentary' }, labelParams: { number: 3 } },
        { label: { key: 'menu.captions', text: 'Captions' }, labelParams: { number: 4 } },
        { label: { key: 'menu.subtitles', text: 'Subtitles' }, labelParams: { number: 5 } },
        { label: trackNumber, labelParams: { number: 6 } },
      ]);
    });

    it('keeps track numbers when an earlier track is removed', () => {
      const core = new VideoTrackRadioGroupCore();
      const tracks: MediaVideoTrackState['videoTrackList'] = [
        { id: 'a', label: '', language: '', selected: true },
        { id: 'b', label: '', language: '', selected: false },
        { id: 'c', label: '', language: '', selected: false },
      ];

      core.setMedia(createMediaState({ videoTrackList: tracks }));
      core.getState();
      core.setMedia(createMediaState({ videoTrackList: tracks.slice(1) }));

      expect(core.getState().options.map((option) => option.labelParams)).toEqual([{ number: 2 }, { number: 3 }]);

      core.setMedia(
        createMediaState({
          videoTrackList: [...tracks.slice(1), { id: 'd', label: '', language: '', selected: false }],
        })
      );

      expect(core.getState().options.map((option) => option.labelParams)).toEqual([
        { number: 2 },
        { number: 3 },
        { number: 4 },
      ]);
    });

    it('restarts track numbers for a list with no known track', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(createMediaState());
      core.getState();
      core.setMedia(
        createMediaState({
          videoTrackList: [
            { id: 'x', label: '', language: '', selected: true },
            { id: 'y', label: '', language: '', selected: false },
          ],
        })
      );

      expect(core.getState().options.map((option) => option.labelParams)).toEqual([{ number: 1 }, { number: 2 }]);
    });

    it('gives options with the same name an accessible name with their position', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(
        createMediaState({
          videoTrackList: [
            { id: '0', kind: 'sign', label: '', language: '', selected: true },
            { id: '1', kind: 'sign', label: '', language: '', selected: false },
            { id: '2', label: 'Front', language: '', selected: false },
            { id: '3', label: 'Front', language: '', selected: false },
            { id: '4', label: '', language: '', selected: false },
            { id: '5', label: '', language: '', selected: false },
          ],
        })
      );

      const position = { key: 'menu.trackPosition', text: '{label} ({position})' };

      expect(core.getState().options.map(({ ariaLabel, ariaLabelParams }) => ({ ariaLabel, ariaLabelParams }))).toEqual(
        [
          { ariaLabel: position, ariaLabelParams: { label: 'Sign language', position: 1 } },
          { ariaLabel: position, ariaLabelParams: { label: 'Sign language', position: 2 } },
          { ariaLabel: position, ariaLabelParams: { label: 'Front', position: 3 } },
          { ariaLabel: position, ariaLabelParams: { label: 'Front', position: 4 } },
          { ariaLabel: undefined, ariaLabelParams: undefined },
          { ariaLabel: undefined, ariaLabelParams: undefined },
        ]
      );
    });

    it('tells options apart by their translated names', () => {
      const core = new VideoTrackRadioGroupCore();
      const translator = createTranslator({ 'menu.captions': 'Untertitel', 'menu.subtitles': 'Untertitel' }, 'de');

      core.setMedia(
        createMediaState({
          videoTrackList: [
            { id: '0', kind: 'captions', label: '', language: '', selected: true },
            { id: '1', kind: 'subtitles', label: '', language: '', selected: false },
            { id: '2', label: 'Front', language: '', selected: false },
          ],
        })
      );

      expect(core.getState(translator).options.map((option) => option.ariaLabelParams)).toEqual([
        { label: 'Untertitel', position: 1 },
        { label: 'Untertitel', position: 2 },
        undefined,
      ]);
    });

    it('has no value when no track is selected', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(
        createMediaState({
          videoTrackList: [
            { id: 'front', label: 'Front', language: '', selected: false },
            { id: 'side', label: 'Side', language: '', selected: false },
          ],
        })
      );

      expect(core.getState().value).toBe('');
    });

    it('marks availability unavailable with one track', () => {
      const core = new VideoTrackRadioGroupCore();

      core.setMedia(
        createMediaState({ videoTrackList: [{ id: 'front', label: 'Front', language: '', selected: true }] })
      );

      expect(core.getState()).toMatchObject({ availability: 'unavailable', disabled: true, hidden: true });
    });
  });

  describe('getLabel', () => {
    it('returns the default label', () => {
      const core = new VideoTrackRadioGroupCore();

      expect(core.getLabel(createState())).toMatchObject({ key: 'menu.video', text: 'Video' });
    });

    it('returns a custom string label', () => {
      const core = new VideoTrackRadioGroupCore({ label: 'Camera' });

      expect(core.getLabel(createState())).toBe('Camera');
    });
  });

  describe('getTrackLabel', () => {
    it('uses a custom formatter', () => {
      const core = new VideoTrackRadioGroupCore({
        formatTrack: (track) => `${track.kind}: ${track.label}`,
      });

      expect(core.getTrackLabel({ id: '0', kind: 'main', label: 'Front', language: '', selected: false })).toBe(
        'main: Front'
      );
    });
  });

  describe('selectValue', () => {
    it('selects a known track', () => {
      const core = new VideoTrackRadioGroupCore();
      const media = createMediaState();

      core.selectValue(media, 'side');

      expect(media.selectVideoTrack).toHaveBeenCalledWith('side');
    });

    it('does nothing for an unknown track', () => {
      const core = new VideoTrackRadioGroupCore();
      const media = createMediaState();

      core.selectValue(media, 'top');

      expect(media.selectVideoTrack).not.toHaveBeenCalled();
    });

    it('does nothing when disabled', () => {
      const core = new VideoTrackRadioGroupCore({ disabled: true });
      const media = createMediaState();

      core.selectValue(media, 'side');

      expect(media.selectVideoTrack).not.toHaveBeenCalled();
    });
  });
});
