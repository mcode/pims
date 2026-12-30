import { act, render, screen } from '@testing-library/react';
import axios from 'axios';
import App from './App';

vi.mock('axios');

test('renders App', async () => {
  vi.mocked(axios.get)
    .mockResolvedValueOnce({
      data: { useIntermediary: false, intermediaryUrl: '', remsAdminUrl: '', ehrUrl: '' }
    })
    .mockResolvedValueOnce({ data: [] });

  await act(async () => {
    render(<App />);
  });

  expect(screen.getByRole('heading', { name: 'Pharmacy' })).toBeInTheDocument();
});
