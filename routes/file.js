const express = require('express');
const router = express.Router();
const fileController = require('../controllers/file');
const { FILES } = require('../utils/fileStore');

for (const name of FILES) {
    router.get(`/${name}`, fileController[name].get);
    router.post(`/${name}`, fileController[name].post);
}

module.exports = router;
