'use strict';

const TrainingConfig = {
  revision: '2026-12-10-chest-legs',
  cycle: ['A', 'B', 'C', 'B'],
  menus: {
    A: {
      label: 'A胸メイン',
      exercises: [['ベンチプレス', 4], ['ダンベルプレス', 3], ['ディップス', 3, true], ['ブルガリアンスクワット（軽め）', 2]],
    },
    B: {
      label: 'B',
      exercises: [['チンニング', 4, true], ['デッドリフト', 3], ['ダンベルアームカール', 2]],
    },
    C: {
      label: 'A脚メイン',
      exercises: [['スクワット', 3], ['サイドレイズ', 3], ['ベンチプレス（軽め）', 2]],
    },
  },
  bodyweightExercises: ['チンニング', '懸垂', 'チンニング（懸垂）', 'ディップス', 'ディップ', 'レッグレイズ', '腕立て伏せ', 'クランチ'],
};

if (typeof module !== 'undefined') module.exports = TrainingConfig;
