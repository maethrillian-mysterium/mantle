// @vitest-environment jsdom
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { App } from '../src/App.js';

afterEach(cleanup);

describe('App', () => {
  it('renders the inbox shell', () => {
    render(<App />);
    expect(screen.getByRole('heading', { name: 'Mantle inbox' })).toBeTruthy();
  });
});
