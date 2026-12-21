import { describe, expect, it } from 'vitest';
import { type KeywordCategory, matchCategories } from './skill-rules.js';

const DESIGN: KeywordCategory = { id: 'interface-design', label: 'Interface and design', keywords: ['ui', 'ux', 'front-end', 'landing page', 'css', 'colour'] };
const DATA: KeywordCategory = { id: 'data', label: 'Data', keywords: ['sql', 'c++', 'données', 'a.b'] };
const EMPTY: KeywordCategory = { id: 'empty', label: 'Empty', keywords: [] };
const match = (prompt: string): string[] => matchCategories(prompt, [DESIGN, DATA, EMPTY]);

describe('category matching', () => {
  it.each([
    'Give this a better UI',
    'ui',
    'Fix the UI.',
    'the "ui" needs work',
    'ui/ux review',
    'Is the UX (and the ui) fine?',
    'a ui-kit for forms',
    'Write the CSS for it',
    'Build a landing page for the launch',
    'a LANDING   PAGE please',
    'a landing\npage, quickly',
    'a landing\tpage',
    'tidy the front-end',
    'pick a colour',
  ])('matches "%s"', (prompt) => {
    expect(match(prompt)).toEqual(['interface-design']);
  });

  it.each([
    'build it quickly',
    'a quick fruit guide',
    'the suite of builds',
    'GUI toolkit',
    'uix',
    'ui2',
    'ui_kit',
    'my_ui',
    'luxury goods',
    'process the accss log',
    'landing the page',
    'landingpage',
    'a landing pages index',
    'frontend',
    'colours',
    'équipe',
    'guía de estilo',
    'büild',
    '',
  ])('does not match "%s"', (prompt) => {
    expect(match(prompt)).toEqual([]);
  });

  it('treats letters of any script as part of a word', () => {
    expect(match('les données du client')).toEqual(['data']);
    expect(match('métadonnées')).toEqual([]);
    expect(matchCategories('the ui работает', [DESIGN])).toEqual(['interface-design']);
    expect(matchCategories('éui', [DESIGN])).toEqual([]);
    expect(matchCategories('uié', [DESIGN])).toEqual([]);
  });

  it('reads a keyword literally, not as a pattern', () => {
    expect(match('port it to C++ today')).toEqual(['data']);
    expect(match('port it to C today')).toEqual([]);
    expect(match('see a.b for it')).toEqual(['data']);
    expect(match('see axb for it')).toEqual([]);
    expect(matchCategories('anything at all', [{ id: 'x', label: 'X', keywords: ['.*', '(', '[a-z]+', '   '] }])).toEqual([]);
  });

  it('returns every matching category once, in the order the categories were given', () => {
    expect(match('a UI over the SQL data, with css and ux')).toEqual(['interface-design', 'data']);
    expect(matchCategories('a UI over the SQL data', [EMPTY, DATA, DESIGN])).toEqual(['data', 'interface-design']);
    expect(matchCategories('a UI', [])).toEqual([]);
  });

  it('gives the same answer every time', () => {
    const prompt = 'Design the ui, then the UI again, for the landing page';
    const first = match(prompt);
    for (let run = 0; run < 5; run += 1) expect(match(prompt)).toEqual(first);
  });
});
