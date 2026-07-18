const path = require('path');
const bcrypt = require('bcryptjs');
const readline = require('readline');
const { closeDb } = require('@librechat/data-schemas');
require('module-alias')({ base: path.resolve(__dirname, '..', 'api') });
const { findUser, updateUser } = require('~/models');
const connect = require('./connect');

const rl = readline.createInterface({
  input: process.stdin,
  output: process.stdout,
});

const question = (query) => new Promise((resolve) => rl.question(query, resolve));

const resetPassword = async () => {
  try {
    await connect();

    const email = await question('Enter user email: ');
    const user = await findUser({ email });

    if (!user) {
      console.error('User not found!');
      await closeDb();
      process.exit(1);
    }

    let validPassword = false;
    let newPassword;

    while (!validPassword) {
      newPassword = await question('Enter new password: ');
      if (newPassword.length < 8) {
        console.log('Password must be at least 8 characters! Please try again.');
        continue;
      }

      const confirmPassword = await question('Confirm new password: ');
      if (newPassword !== confirmPassword) {
        console.log('Passwords do not match! Please try again.');
        continue;
      }

      validPassword = true;
    }

    const salt = await bcrypt.genSalt(10);
    const hashedPassword = await bcrypt.hash(newPassword, salt);

    await updateUser(user._id, {
      password: hashedPassword,
    });

    console.log('Password successfully reset!');
    await closeDb();
    process.exit(0);
  } catch (err) {
    console.error('Error resetting password:', err);
    await closeDb();
    process.exit(1);
  } finally {
    rl.close();
  }
};

resetPassword();
