#!/usr/bin/env bash
# ==============================================================================
# HROne Attendance & WhatsApp Autonomous Worker - 1-Click VPS Deployment Script
# Designed for Oracle Cloud / Ubuntu 22.04 / 24.04 LTS (Always Free Tier)
# ==============================================================================

set -e

echo "===================================================="
echo "   HROne Autonomous Cloud Worker - VPS Installer    "
echo "===================================================="

# 1. Update OS packages
echo "[1/6] Updating Ubuntu package repositories..."
sudo apt-get update -y && sudo apt-get upgrade -y
sudo apt-get install -y curl git build-essential ufw

# 2. Install Node.js 20 LTS
echo "[2/6] Installing Node.js 20 LTS..."
if ! command -v node &> /dev/null; then
    curl -fsSL https://deb.nodesource.com/setup_20.x | sudo -E bash -
    sudo apt-get install -y nodejs
fi
echo "Node version: $(node -v)"
echo "NPM version: $(npm -v)"

# 3. Install Global Process Manager (PM2)
echo "[3/6] Installing PM2 Process Manager..."
sudo npm install -g pm2 tsx

# 4. Clone or Pull Latest Project Repository
PROJECT_DIR="$HOME/hrone"
REPO_URL="https://github.com/iamadityaupadhyay/hrone.git"

if [ -d "$PROJECT_DIR" ]; then
    echo "[4/6] Updating existing project in $PROJECT_DIR..."
    cd "$PROJECT_DIR"
    git pull origin main
else
    echo "[4/6] Cloning project to $PROJECT_DIR..."
    git clone "$REPO_URL" "$PROJECT_DIR"
    cd "$PROJECT_DIR"
fi

# 5. Install Dependencies
echo "[5/6] Installing Node.js dependencies..."
npm install

# 6. Configure Environment File if not exists
if [ ! -f ".env.local" ]; then
    echo "Creating .env.local configuration..."
    cat <<EOT > .env.local
MONGODB_URI="mongodb+srv://uaditya219_db_user:Fstc7mP8uV2W3HWr@cluster0.z40goxj.mongodb.net/test?retryWrites=true&w=majority&appName=Cluster0"
MONGODB_DB="test"
UPI_ID="aditya.upadhyay.1@superyes"
UPI_NAME="Aditya Upadhyay"
PORT=3000
EOT
    echo ".env.local created successfully."
fi

# 7. Start Autonomous Worker with PM2
echo "[6/6] Launching 24/7 Attendance Scheduler & WhatsApp Bot with PM2..."
pm2 delete hrone-worker 2>/dev/null || true
pm2 start "npx tsx src/worker/scheduler.ts" --name "hrone-worker" --max-memory-restart 300M

# Configure Auto-Start on System Boot
sudo env PATH=$PATH:/usr/bin pm2 startup systemd -u $USER --hp $HOME
pm2 save

echo "===================================================="
echo "✅ HROne Worker Successfully Deployed on VPS!"
echo "• PM2 Status: Run 'pm2 status'"
echo "• Live Logs:  Run 'pm2 logs hrone-worker'"
echo "===================================================="
