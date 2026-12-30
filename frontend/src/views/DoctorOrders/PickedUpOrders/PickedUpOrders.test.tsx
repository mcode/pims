import { render, screen, waitFor } from '@testing-library/react';
import PickedUpOrders from './PickedUpOrders';
import axios from 'axios';

vi.mock('axios');
describe('<PickedUpOrders />', () => {
  it('renders the order card with no doctor orders', async () => {
    axios.get = vi.fn().mockImplementationOnce(() => Promise.resolve({ data: [] }));
    render(<PickedUpOrders />);

    await waitFor(() => {
      const linkElement = screen.getByText(/picked up orders/i);
      expect(linkElement).toBeInTheDocument();
    });
  });
});
