'use strict';

const TrainingConfig = {
  revision: '2026-12-07-2',
  menus: {
    A: {
      label: 'ベンチ・スクワット',
      exercises: [['ベンチプレス', 4], ['フルスクワット', 3], ['インクラインダンベルプレス', 3], ['サイドレイズ', 3]],
    },
    B: {
      label: 'デッド・懸垂',
      exercises: [['デッドリフト', 3], ['懸垂', 4], ['ローイング', 3], ['レッグカール', 3], ['アームカール', 2]],
    },
  },
  bodyweightExercises: ['懸垂', 'ディップス', '腕立て伏せ', 'クランチ'],
};

if (typeof module !== 'undefined') module.exports = TrainingConfig;
