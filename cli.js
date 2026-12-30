#!/usr/bin/env node
import path from "path";
import os from "os"
import startQuickShare from "./quickshare/index.js";
import {exec} from "child_process"

const commnd = process.argv[2]
const deaultPath = path.join(os.homedir(),".dropair")


function run(commnd){
    exec(commnd, (error, stdout, stderr) => {
        if (error) {
            console.error(`exec error: ${error}`);
            process.exitCode = 1;
            return;
        }
        if(stderr){
            console.log(stderr)
        }
        if(stdout){
            console.log(stdout)
        }
    })

}


function unistall() {
    console.log("Uninstalling Dropair...");
    console.log(`Removing Dropair from: ${deaultPath}`);
    run(`cd ${deaultPath} && npm unlink -g && rm -rf ${deaultPath}`)
}

function update() {
    console.log("Updating Dropair...");
    console.log(`Repository: ${deaultPath}`);
    console.log("Pulling the latest changes...");

    run(`cd ${deaultPath} && git pull && npm link`)
}

function help() {
   console.log(`
Usage:

    dropair             Receive files from Android Quick Share into this folder
    dropair --help      Show help
    dropair --uninstall Uninstall dropair
    dropair --update    Update dropair
`)
}



switch(commnd){
    case undefined:
        startQuickShare();
        break;
    case "--uninstall":
        unistall();
        break;
    case "--update":
        update();
        break;
    case "--help":
        help();
        break;
    default:
        console.log('Run "dropair --help" for available options.');
        break;
}

