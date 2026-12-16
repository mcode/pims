#!/bin/sh

cd frontend || exit 1
node --run build:prod || exit 1
node --run preview & SERVER_PID=$!

cd ../backend || exit 1
node --run start:prod & BACKEND_SERVER_PID=$!

# Handle application background process exiting
wait $SERVER_PID $BACKEND_SERVER_PID
EXIT_CODE=$?
echo "application exited with exit code $EXIT_CODE..."
