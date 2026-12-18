const endpoints = [
  `http://localhost:${process.env.BACKEND_PORT || 5051}/doctorOrders/api/getRx/pending`,
  `http://localhost:${process.env.PORT || 5050}`,
];

async function checkHealth() {
  for (const endpoint of endpoints) {
    const response = await fetch(endpoint, { method: 'HEAD' });
    if (!response.ok) {
      throw new Error(`${endpoint} returned HTTP ${response.status}`);
    }
  }
}

checkHealth().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
