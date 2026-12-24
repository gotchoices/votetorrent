/**
 * BallotSignatureTaskDetails.test.tsx — the ballot confirmation page shows the whole ballot the
 * officer's one signature confirms, not only the network and description.
 */
import React from 'react';
import renderer from 'react-test-renderer';
import { BallotSignatureTaskDetails } from '../BallotSignatureTaskDetails';

jest.mock('@react-navigation/native', () => ({
  useTheme: () => ({ dark: false, colors: { text: '#000', textSecondary: '#666' } }),
}));

jest.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, o?: Record<string, unknown>) => (o ? `${key}:${JSON.stringify(o)}` : key),
  }),
}));

function task(overrides: Record<string, unknown> = {}) {
  return {
    signatureType: 'ballot',
    network: { name: 'KH Net 2' },
    ballot: {
      proposed: {
        id: 'b1',
        electionId: 'e1',
        authorityId: 'a1',
        description: 'KH County Mayor',
        districts: [],
        questions: [
          {
            code: 'mayor',
            title: 'Mayor',
            instructions: 'Pick one',
            type: 'select',
            options: [
              { code: 'anita', title: 'Anita', details: 'Incumbent' },
              { code: 'chandra', title: 'Chandra' },
            ],
          },
          {
            code: 'parks',
            title: 'Parks budget',
            instructions: '',
            type: 'score',
            required: false,
            scoreRange: { min: 0, max: 10, step: 1 },
            options: [{ code: 'yes', title: 'Fund parks' }],
          },
        ],
        ...overrides,
      },
    },
  } as never;
}

function mount(el: React.ReactElement): renderer.ReactTestRenderer {
  let tr!: renderer.ReactTestRenderer;
  renderer.act(() => {
    tr = renderer.create(el);
  });
  return tr;
}

function texts(tr: renderer.ReactTestRenderer): string[] {
  return tr.root
    .findAll((n) => (n.type as unknown) === 'Text')
    .map((n) => [].concat(n.props.children).join(''));
}

describe('BallotSignatureTaskDetails', () => {
  it('shows the network, description and that no districts limit the ballot', () => {
    const all = texts(mount(<BallotSignatureTaskDetails task={task()} />)).join('\n');
    expect(all).toContain('KH Net 2');
    expect(all).toContain('KH County Mayor');
    expect(all).toContain('ballotTaskNoDistricts');
  });

  it('lists the districts when the ballot has them', () => {
    const all = texts(mount(<BallotSignatureTaskDetails task={task({ districts: ['d1', 'd2'] })} />)).join('\n');
    expect(all).toContain('d1, d2');
  });

  it('shows every question with its code, type, instructions, limits and every option', () => {
    const all = texts(mount(<BallotSignatureTaskDetails task={task()} />)).join('\n');
    expect(all).toContain('ballotTaskQuestionHeading:{"n":1,"title":"Mayor"}');
    expect(all).toContain('mayor');
    expect(all).toContain('select');
    expect(all).toContain('Pick one');
    expect(all).toContain('ballotTaskSelectionRange:{"min":1,"max":1}');
    expect(all).toContain('ballotTaskAnswerRequired');
    expect(all).toContain('1. Anita (anita)');
    expect(all).toContain('Incumbent');
    expect(all).toContain('2. Chandra (chandra)');
  });

  it('shows a score question\'s range and an optional answer, and skips empty instructions', () => {
    const all = texts(mount(<BallotSignatureTaskDetails task={task()} />)).join('\n');
    expect(all).toContain('ballotTaskQuestionHeading:{"n":2,"title":"Parks budget"}');
    expect(all).toContain('ballotTaskScoreValues:{"min":0,"max":10,"step":1}');
    expect(all).toContain('ballotTaskAnswerOptional');
    expect(all.split('\n').filter((l) => l.startsWith('instructions')).length).toBe(1);
  });
});
