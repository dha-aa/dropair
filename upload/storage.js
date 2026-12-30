import multer from "multer";
import getCwd from "../utils/cwd.js";


const storage = multer.diskStorage({
    destination:function (req,file,cb) {
        cb(null,getCwd());
    },
    filename: function(req,file,cb){
        console.log(`File uploaded: ${file.originalname}`)
        cb(null,file.originalname)
    }
})

// Browsers send file names as UTF-8; multer reads them as latin1 by default,
// which garbles names in Hindi and other scripts.
const upload = multer({storage:storage, defParamCharset:"utf8"}).array("file");

export {
    upload
}

