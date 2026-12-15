/**
 * The results screen's disputed-voter copy: a voter who sent two different votes (from two devices).
 * The tally keeps the first vote recorded for that voter, so the copy says exactly that, in both languages,
 * singular (`countKey` picks `<key>One` for 1) and plural.
 *
 * Renderer-free: imports only the exported `resources` object.
 */

import { resources } from '../index';
import { countKey } from '../count-key';

const en = resources.en.translation as Record<string, string>;
const es = resources.es.translation as Record<string, string>;

describe('results: disputed voter copy', () => {
	it('reads plainly in English, singular and plural', () => {
		expect(en[countKey('resultsDisputed', 1)]).toBe('1 voter disputed: sent two different votes. Only the first one recorded is counted.');
		expect(en[countKey('resultsDisputed', 2)]).toBe('{{count}} voters disputed: each sent two different votes. Only the first one recorded is counted.');
		expect(en.resultsDisputedRegistrants).toBe('Disputed registrant IDs: {{ids}}');
	});

	it('reads plainly in Spanish, singular and plural', () => {
		expect(es[countKey('resultsDisputed', 1)]).toBe('1 votante en disputa: envió dos votos diferentes. Solo se cuenta el primero registrado.');
		expect(es[countKey('resultsDisputed', 2)]).toBe('{{count}} votantes en disputa: cada uno envió dos votos diferentes. Solo se cuenta el primero registrado.');
		expect(es.resultsDisputedRegistrants).toBe('ID de registrantes en disputa: {{ids}}');
	});
});
