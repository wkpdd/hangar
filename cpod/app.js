'use strict';

/**
 * cPanel "Setup Node.js App" startup file. Passenger loads this; everything
 * else lives in src/supervisor.js.
 */

require('./src/supervisor').main();
